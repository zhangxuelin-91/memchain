//! Skill 检测/导入 + MCP 测试连接（sidecar `scanSkillDir` /
//! `detectSkills` / `POST /api/skills/import` / `mcpTest` 迁移）。
//!
//! Skill 口径与 sidecar 一致：父目录下每个子目录里有 `SKILL.md`
//! 才算一个 skill；name 取 frontmatter `name:` 行、缺失用目录名；
//! desc 取 `description:` 行、缺失用正文首个非空非标题行，
//! 截 140 字。两处刻意差异：
//! - 扫描结果按目录名排序（sidecar 是 readdir 原始序、跨平台
//!   不稳定；界面列表要确定性，与插件注册表同口径）；
//! - desc 截断按 Unicode 字符计（JS slice 按 UTF-16 码元，
//!   可能截断代理对；字符口径更稳，140 上限不变）。
//!
//! MCP 在 [`mcp`]：spawn 子进程、发 JSON-RPC `initialize`、
//! 限时等 `id=1` 的 result、回收子进程。

pub mod discover;
pub mod mcp;
pub mod scope;

pub use discover::{
    detect_skills_full, detect_skills_known, discover_mcp, known_skill_dirs,
    scan_home_skills, scan_root_skills, scan_skill_dir_deep, DiscoveredMcp,
};

pub use mcp::{
    mcp_test, McpCallOutcome, McpServerConfig, McpSession, McpTestRequest, McpTestResult,
    McpTool, McpToolRegistry,
};
pub use scope::{
    effective_scope, narrow_descendants, scope_cap, scope_expansion, ChatScope, EffectiveScope,
};

use std::path::{Path, PathBuf};

/// 一个检测到的 Skill（sidecar `{name, desc, path, source}`）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Skill {
    pub name: String,
    pub desc: String,
    /// skill 目录路径（`join(dir, 子目录名)`，与 sidecar 同形）。
    pub path: PathBuf,
    /// 来源标签（本机 ~/.muse/skills / 手动导入 等）。
    pub source: String,
}

/// 一路扫描记录（sidecar `scanned` 元素，供界面展示扫了哪）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScannedDir {
    pub dir: PathBuf,
    pub source: String,
    pub found: usize,
}

/// 扫描一个父目录（sidecar `scanSkillDir`）：目录不存在/读不了
/// 返回空（不报错，检测是尽力而为）；只看直接子目录（符号
/// 链接目录不跟随，与 Node Dirent.isDirectory 同口径）。
pub fn scan_skill_dir(dir: &Path, source: &str) -> Vec<Skill> {
    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(_) => return Vec::new(),
    };
    let mut names: Vec<String> = Vec::new();
    for entry in entries.flatten() {
        // path.is_dir() 跟随符号链接/junction（file_type 不跟，
        // Windows 上 junction 挂的 skill 目录会被漏掉）
        if entry.path().is_dir() {
            names.push(entry.file_name().to_string_lossy().to_string());
        }
    }
    names.sort();
    let mut out = Vec::new();
    for name in names {
        // skill.md 大小写不敏感（Windows 本就如此，Linux 上也认）
        let child = dir.join(&name);
        let skill_file = ["SKILL.md", "skill.md", "Skill.md"]
            .iter()
            .map(|f| child.join(f))
            .find(|f| f.is_file());
        let Some(skill_file) = skill_file else { continue };
        let bytes = match std::fs::read(&skill_file) {
            Ok(b) => b,
            Err(_) => continue,
        };
        // Node readFile utf8 对非法字节做替换不报错，同口径 lossy
        let text = String::from_utf8_lossy(&bytes);
        out.push(parse_skill_md(&text, &name, dir.join(&name), source));
    }
    out
}

/// 解析 SKILL.md 的 name/desc（sidecar 正则口径，见模块头）。
pub fn parse_skill_md(text: &str, dir_name: &str, path: PathBuf, source: &str) -> Skill {
    let name = frontmatter_value(text, "name")
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| dir_name.to_string());
    let desc_raw = frontmatter_value(text, "description").unwrap_or_else(|| {
        text.lines()
            .find(|l| {
                let t = l.trim();
                !t.is_empty() && !l.starts_with('#') && !l.starts_with("---")
            })
            .unwrap_or("")
            .to_string()
    });
    let desc: String = desc_raw.trim().chars().take(140).collect();
    Skill {
        name,
        desc,
        path,
        source: source.to_string(),
    }
}

/// `^key:\s*(.+)$` 多行正则等价：首个以 `key:` 开头且冒号后
/// 至少有一个字符的行，取冒号后内容 trim；全空白时返回空串
/// （JS 捕获空白后 trim 为空、走 `||` 兜底，与返回空串同效）。
fn frontmatter_value(text: &str, key: &str) -> Option<String> {
    let prefix = format!("{key}:");
    for line in text.lines() {
        if let Some(rest) = line.trim_start().strip_prefix(&prefix) {
            if rest.is_empty() {
                continue; // \s*(.+) 至少要一个字符，此行不匹配、继续找
            }
            // YAML 引号值去引号（name: "foo" 不该带引号展示）
            let v = rest.trim().trim_matches(|c| c == '"' || c == '\'');
            return Some(v.to_string());
        }
    }
    None
}

/// 默认检测目录：市面 agent 已知 skill 目录表（discover）。
pub fn default_skill_dirs(home: &Path) -> Vec<(PathBuf, String)> {
    known_skill_dirs(home)
}

/// 全量检测（界面用）：已知目录 + extra + 用户目录全盘检索。
/// 聊天注入走 detect_skills_known 快路，不每次全盘扫。
pub fn detect_skills(home: &Path, extra_dirs: &[PathBuf]) -> (Vec<Skill>, Vec<ScannedDir>) {
    detect_skills_full(home, extra_dirs)
}

/// 按给定目录表检测（测试与自定义来源用；`detect_skills` 的内核）。
pub fn detect_skills_in(dirs: &[(PathBuf, String)]) -> (Vec<Skill>, Vec<ScannedDir>) {
    let dirs: Vec<(PathBuf, String)> = dirs.to_vec();
    let mut seen: Vec<PathBuf> = Vec::new();
    let mut skills = Vec::new();
    let mut scanned = Vec::new();
    for (dir, source) in dirs {
        let found = scan_skill_dir_deep(&dir, &source, 4);
        scanned.push(ScannedDir {
            dir,
            source,
            found: found.len(),
        });
        for sk in found {
            if !seen.contains(&sk.path) {
                seen.push(sk.path.clone());
                skills.push(sk);
            }
        }
    }
    (skills, scanned)
}

/// 指定路径导入（sidecar `POST /api/skills/import`）：传装有多个
/// skill 的父目录、或单个 skill 目录都认；找不到报 sidecar
/// 同文案 hint。路径尾斜杠容忍（sidecar 字符串等值比较会漏，
/// 这里归一后比，属修复不属改口径）。
pub fn import_skills(path: &Path) -> Result<Vec<Skill>, String> {
    if path.as_os_str().is_empty() {
        return Err("先选择或填写 Skill 路径".to_string());
    }
    let mut skills = scan_skill_dir_deep(path, "手动导入", 4);
    if skills.is_empty() {
        if let Some(parent) = path.parent() {
            let want = normalize_path(path);
            skills = scan_skill_dir(parent, "手动导入")
                .into_iter()
                .filter(|sk| normalize_path(&sk.path) == want)
                .collect();
        }
    }
    if skills.is_empty() {
        return Err(
            "这个路径下没找到 SKILL.md：请选择 Skill 文件夹或包含多个 Skill 的目录".to_string(),
        );
    }
    Ok(skills)
}

fn normalize_path(p: &Path) -> PathBuf {
    // 去掉尾部分隔符（PathBuf 本身已归一，这里只处理根外冗余）
    let s = p.to_string_lossy();
    let trimmed = s.trim_end_matches(['/', '\\']);
    if trimmed.is_empty() {
        p.to_path_buf()
    } else {
        PathBuf::from(trimmed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDir(PathBuf);
    impl TempDir {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "memchain-skills-test-{tag}-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            std::fs::create_dir_all(&dir).unwrap();
            TempDir(dir)
        }
        fn skill(&self, dir_name: &str, md: &str) {
            let d = self.0.join(dir_name);
            std::fs::create_dir_all(&d).unwrap();
            std::fs::write(d.join("SKILL.md"), md).unwrap();
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn scan_parses_frontmatter_and_fallbacks() {
        let dir = TempDir::new("scan");
        dir.skill(
            "alpha",
            "---\nname: 阿尔法\ndescription: 第一个技能\n---\n# Alpha\n正文\n",
        );
        dir.skill("beta", "# Beta 标题\n这是 beta 的正文首行\n第二行\n");
        dir.skill("gamma", "---\nname:   \ndescription:\n---\ngamma 正文\n");
        // 没有 SKILL.md 的目录、普通文件都不算
        std::fs::create_dir_all(dir.0.join("not-a-skill")).unwrap();
        std::fs::write(dir.0.join("loose.md"), "name: loose\n").unwrap();

        let skills = scan_skill_dir(&dir.0, "测试源");
        let names: Vec<&str> = skills.iter().map(|s| s.name.as_str()).collect();
        assert_eq!(names, vec!["阿尔法", "beta", "gamma"]); // 按目录名排序
        assert_eq!(skills[0].desc, "第一个技能");
        assert_eq!(skills[0].source, "测试源");
        assert_eq!(skills[0].path, dir.0.join("alpha"));
        // beta：无 frontmatter，name 用目录名、desc 用正文首行（跳标题）
        assert_eq!(skills[1].desc, "这是 beta 的正文首行");
        // gamma：name 全空白走目录名；description: 后无字符不匹配，
        // desc 落到正文首行（--- 与 name 行……name 行是首个非空非标题行）
        assert_eq!(skills[2].desc, "name:");
        // 不存在的目录返回空不报错
        assert!(scan_skill_dir(&dir.0.join("nope"), "x").is_empty());
    }

    #[test]
    fn desc_truncated_to_140_chars() {
        let long = "技".repeat(200);
        let sk = parse_skill_md(
            &format!("description: {long}\n"),
            "d",
            PathBuf::from("/x/d"),
            "s",
        );
        assert_eq!(sk.desc.chars().count(), 140);
    }

    #[test]
    fn detect_dedupes_by_path_and_reports_scanned() {
        let home = TempDir::new("home");
        let claude_skills = home.0.join(".Muse").join("skills");
        std::fs::create_dir_all(claude_skills.join("one")).unwrap();
        std::fs::write(
            claude_skills.join("one").join("SKILL.md"),
            "name: one\ndescription: d1\n",
        )
        .unwrap();
        // 同一目录出现两路：path 去重只留一份（用 detect_skills_in
        // 控目录表，不依赖本机 /opt/muse/skills 是否真有技能）
        let dirs = vec![
            (claude_skills.clone(), "本机 ~/.muse/skills".to_string()),
            (
                home.0.join("workspace/custom-skills"),
                "workspace/custom-skills".to_string(),
            ),
            (claude_skills.clone(), "指定目录".to_string()),
        ];
        let (skills, scanned) = detect_skills_in(&dirs);
        assert_eq!(skills.len(), 1);
        assert_eq!(skills[0].source, "本机 ~/.muse/skills");
        assert_eq!(scanned.len(), 3);
        assert_eq!(scanned[0].found, 1);
        assert_eq!(scanned[1].found, 0);
        assert_eq!(scanned[2].source, "指定目录");
        assert_eq!(scanned[2].found, 1);
        // 默认目录表形状（不真扫，避免依赖本机环境）
        let defaults = default_skill_dirs(&home.0);
        assert!(defaults.len() >= 15);
        assert_eq!(defaults[0].0, home.0.join(".claude/skills"));
        assert!(defaults.iter().any(|(d, _)| *d == claude_skills));
        assert_eq!(defaults.last().unwrap().1, "系统技能库");
    }

    #[test]
    fn import_parent_single_and_missing() {
        let dir = TempDir::new("import");
        dir.skill("s1", "name: s1\n");
        dir.skill("s2", "name: s2\n");
        // 父目录：两个都导入
        let got = import_skills(&dir.0).unwrap();
        assert_eq!(got.len(), 2);
        assert_eq!(got[0].source, "手动导入");
        // 单个 skill 目录
        let got = import_skills(&dir.0.join("s2")).unwrap();
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].name, "s2");
        // 尾斜杠容忍
        let with_slash = PathBuf::from(format!("{}/", dir.0.join("s1").display()));
        assert_eq!(import_skills(&with_slash).unwrap()[0].name, "s1");
        // 空路径 / 找不到：sidecar 同文案
        assert_eq!(
            import_skills(Path::new("")).unwrap_err(),
            "先选择或填写 Skill 路径"
        );
        let empty = TempDir::new("import-empty");
        let err = import_skills(&empty.0).unwrap_err();
        assert!(err.contains("没找到 SKILL.md"), "{err}");
    }
}
