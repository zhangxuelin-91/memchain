//! 环境自检 + 自动部署（0.7.2 Avery：CTF 缺环境时 AI
//! 不会在本机运行/部署；有 WSL 直接用 WSL，没有就帮部署，
//! 缺什么部署什么，零手动配置）。
//!
//! 纯逻辑层：工具目录（apt/pip/winget 三路）、安装计划、
//! 命令路由（WSL/本机自动选）、缺失工具名解析、WSL 发行版
//! 清单解析。真执行在 routes 的 env_check/env_install/
//! run_command 里走 Sandbox 权限档（view 拒绝部署）。

/// 命令在哪跑：自动路由 / 强制 WSL / 强制本机。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShellRoute {
    Auto,
    Wsl,
    Native,
}

impl ShellRoute {
    pub fn parse(s: &str) -> ShellRoute {
        match s.trim().to_ascii_lowercase().as_str() {
            "wsl" | "linux" | "bash" => ShellRoute::Wsl,
            "native" | "local" | "windows" | "cmd" | "powershell" => {
                ShellRoute::Native
            }
            _ => ShellRoute::Auto,
        }
    }
}

/// 工具目录条目：apt 包 / pip 包 / winget id（空=该路无）。
pub struct ToolSpec {
    pub name: &'static str,
    pub apt: &'static str,
    pub pip: &'static str,
    pub winget: &'static str,
    /// Linux 原生工具：有 WSL 时优先在 WSL 里跑/装。
    pub linux_first: bool,
}

const fn t(
    name: &'static str,
    apt: &'static str,
    pip: &'static str,
    winget: &'static str,
    linux_first: bool,
) -> ToolSpec {
    ToolSpec { name, apt, pip, winget, linux_first }
}

pub const TOOL_CATALOG: &[ToolSpec] = &[
    t("python3", "python3 python3-pip", "", "Python.Python.3.12", false),
    t("python", "python3 python3-pip", "", "Python.Python.3.12", false),
    t("pip", "python3-pip", "", "", false),
    t("pip3", "python3-pip", "", "", false),
    t("node", "nodejs npm", "", "OpenJS.NodeJS", false),
    t("git", "git", "", "Git.Git", false),
    t("curl", "curl", "", "cURL.cURL", false),
    t("wget", "wget", "", "JernejSimoncic.Wget", true),
    t("openssl", "openssl", "", "ShiningLight.OpenSSL", false),
    t("7z", "p7zip-full", "", "7zip.7zip", false),
    t("unzip", "unzip", "", "", true),
    t("file", "file", "", "", true),
    t("strings", "binutils", "", "", true),
    t("xxd", "xxd", "", "", true),
    t("jq", "jq", "", "jqlang.jq", false),
    t("rg", "ripgrep", "", "BurntSushi.ripgrep.MSVC", false),
    t("nmap", "nmap", "", "Insecure.Nmap", false),
    t("sqlmap", "sqlmap", "sqlmap", "", true),
    t("ffuf", "ffuf", "", "ffuf.ffuf", true),
    t("gobuster", "gobuster", "", "", true),
    t("dirsearch", "", "dirsearch", "", true),
    t("nikto", "nikto", "", "", true),
    t("hydra", "hydra", "", "", true),
    t("php", "php-cli", "", "PHP.PHP", false),
    t("java", "default-jre", "", "Microsoft.OpenJDK.21", false),
    t("gdb", "gdb", "", "", true),
    t("checksec", "", "checksec.py", "", true),
    t("ROPgadget", "", "ROPgadget", "", true),
    t("ropper", "", "ropper", "", true),
    t("one_gadget", "", "", "", true),
    t("patchelf", "patchelf", "", "", true),
    t("objdump", "binutils", "", "", true),
    t("readelf", "binutils", "", "", true),
    t("nm", "binutils", "", "", true),
    t("ltrace", "ltrace", "", "", true),
    t("strace", "strace", "", "", true),
    t("qemu-x86_64", "qemu-user", "", "", true),
    t("qemu-aarch64", "qemu-user", "", "", true),
    t("upx", "upx-ucl", "", "UPX.UPX", true),
    t("r2", "radare2", "", "radareorg.radare2", true),
    t("radare2", "radare2", "", "radareorg.radare2", true),
    t("ghidra", "", "", "NationalSecurityAgency.Ghidra", false),
    t("jadx", "", "", "skylot.jadx", false),
    t("apktool", "apktool", "", "iBotPeaches.Apktool", true),
    t("frida", "", "frida-tools", "", false),
    t("dotnet", "", "", "Microsoft.DotNet.SDK.8", false),
    t("hashcat", "hashcat", "", "hashcat.hashcat", false),
    t("john", "john", "", "", true),
    t("hashid", "", "hashid", "", true),
    t("gp", "pari-gp", "", "", true),
    t("sage", "sagemath", "", "", true),
    t("binwalk", "binwalk", "binwalk", "", true),
    t("foremost", "foremost", "", "", true),
    t("exiftool", "libimage-exiftool-perl", "", "OliverBetz.ExifTool", true),
    t("tshark", "tshark", "", "WiresharkFoundation.Wireshark", true),
    t("vol", "", "volatility3", "", true),
    t("steghide", "steghide", "", "", true),
    t("pngcheck", "pngcheck", "", "", true),
    t("ffmpeg", "ffmpeg", "", "Gyan.FFmpeg", false),
    t("convert", "imagemagick", "", "ImageMagick.ImageMagick", true),
    t("zbarimg", "zbar-tools", "", "", true),
    t("pdftotext", "poppler-utils", "", "oschwartz10612.Poppler", true),
    t("olevba", "", "oletools", "", true),
    t("socat", "socat", "", "", true),
    t("nc", "netcat-openbsd", "", "", true),
    t("ncat", "ncat", "", "Insecure.Nmap", true),
    t("tcpdump", "tcpdump", "", "", true),
    t("ssh", "openssh-client", "", "", false),
    t("gcc", "build-essential", "", "", true),
    t("g++", "build-essential", "", "", true),
    t("make", "build-essential", "", "", true),
    t("ruby", "ruby-full", "", "RubyInstallerTeam.Ruby.3.2", true),
    t("perl", "perl", "", "StrawberryPerl.StrawberryPerl", true),
    t("go", "golang-go", "", "GoLang.Go", false),
    t("rustc", "rustc cargo", "", "Rustlang.Rustup", false),
    t("cargo", "cargo", "", "Rustlang.Rustup", false),
];

/// Python 库目录：import 名 → pip 包名。
pub const PY_CATALOG: &[(&str, &str)] = &[
    ("pwn", "pwntools"), ("z3", "z3-solver"), ("Crypto", "pycryptodome"),
    ("requests", "requests"), ("sympy", "sympy"), ("gmpy2", "gmpy2"),
    ("angr", "angr"), ("PIL", "Pillow"), ("capstone", "capstone"),
    ("keystone", "keystone-engine"), ("unicorn", "unicorn"),
    ("frida", "frida"), ("scapy", "scapy"), ("impacket", "impacket"),
    ("oletools", "oletools"), ("volatility3", "volatility3"),
    ("numpy", "numpy"), ("cv2", "opencv-python"), ("sageall", "sagemath"),
];

pub fn tool_spec(name: &str) -> Option<&'static ToolSpec> {
    let n = name.trim();
    TOOL_CATALOG.iter().find(|s| s.name.eq_ignore_ascii_case(n))
}

pub fn py_package(name: &str) -> Option<&'static str> {
    let n = name.trim();
    PY_CATALOG
        .iter()
        .find(|(m, p)| *m == n || p.eq_ignore_ascii_case(n))
        .map(|(_, p)| *p)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstallPlan {
    pub tool: String,
    /// "wsl-apt" | "wsl-pip" | "native-pip" | "winget" | "none"
    pub route: &'static str,
    /// 真执行命令（已按路由拼好，WSL 路由带 wsl 前缀由执行层加）。
    pub command: String,
    pub why: String,
}

/// 缺什么部署什么：有 WSL 且 Linux 工具走 WSL apt/pip；
/// Python 库优先 pip（WSL 内 pip 与本机 pip 按路由）；
/// 无 WSL 走 winget/pip 本机。无路可走明说 none+替代。
pub fn plan_install(
    tool: &str,
    wsl_distro: Option<&str>,
    native_python: bool,
) -> InstallPlan {
    let name = tool.trim().to_string();
    // Python 库：pip 路（import 名或包名都认）
    if let Some(pkg) = py_package(&name) {
        if wsl_distro.is_some() {
            return InstallPlan {
                tool: name,
                route: "wsl-pip",
                command: format!(
                    "python3 -m pip install --user --break-system-packages {pkg} \
                     || python3 -m pip install --user {pkg} \
                     || pip3 install --user --break-system-packages {pkg}"
                ),
                why: format!("Python 库 {pkg} 装进 WSL，用户级免 sudo"),
            };
        }
        return InstallPlan {
            tool: name,
            route: "native-pip",
            command: format!("python -m pip install {pkg}"),
            why: format!("无 WSL，Python 库 {pkg} 装本机 pip"),
        };
    }
    let Some(spec) = tool_spec(&name) else {
        // 目录外工具：WSL 在就 apt 同名包试，本机 pip 同名试，
        // 都不行明说——不假装装上了。
        if wsl_distro.is_some() {
            return InstallPlan {
                tool: name.clone(),
                route: "wsl-apt",
                command: apt_command(&name),
                why: format!("目录外工具 {name}，先按 WSL apt 同名包部署，失败再换路"),
            };
        }
        return InstallPlan {
            tool: name.clone(),
            route: "none",
            command: String::new(),
            why: format!(
                "{name} 不在工具目录且无 WSL：装 WSL（wsl --install）后可 apt 部署，或用内置 recon_file/python 脚本兜底"
            ),
        };
    };
    if wsl_distro.is_some() && spec.linux_first && !spec.apt.is_empty() {
        return InstallPlan {
            tool: name,
            route: "wsl-apt",
            command: apt_command(spec.apt),
            why: format!("Linux 工具装进 WSL（apt {}），不污染本机", spec.apt),
        };
    }
    if wsl_distro.is_some() && !spec.pip.is_empty() && spec.apt.is_empty() {
        return InstallPlan {
            tool: name,
            route: "wsl-pip",
            command: format!(
                "python3 -m pip install --user --break-system-packages {} \
                 || python3 -m pip install --user {}",
                spec.pip, spec.pip
            ),
            why: format!("pip 工具 {} 装进 WSL 用户级", spec.pip),
        };
    }
    if !spec.winget.is_empty() {
        return InstallPlan {
            tool: name,
            route: "winget",
            command: format!(
                "winget install --id {} -e --accept-source-agreements \
                 --accept-package-agreements --disable-interactivity",
                spec.winget
            ),
            why: format!("本机 winget 装 {}", spec.winget),
        };
    }
    if !spec.pip.is_empty() {
        let py = if native_python { "python" } else { "python3" };
        return InstallPlan {
            tool: name,
            route: "native-pip",
            command: format!("{py} -m pip install {}", spec.pip),
            why: format!("本机 pip 装 {}", spec.pip),
        };
    }
    if wsl_distro.is_some() && !spec.apt.is_empty() {
        return InstallPlan {
            tool: name,
            route: "wsl-apt",
            command: apt_command(spec.apt),
            why: format!("WSL apt 装 {}", spec.apt),
        };
    }
    InstallPlan {
        tool: name.clone(),
        route: "none",
        command: String::new(),
        why: format!(
            "{name} 无自动部署路（需手动/官网）：先用内置 recon_file 或 python 脚本兜底，不假装可用；装 WSL 后多数 Linux 工具可 apt 部署"
        ),
    }
}

fn apt_command(pkgs: &str) -> String {
    // sudo -n 非交互：有免密 sudo 直接装；没有则退回
    // apt-get download 提示——明说需要用户在 WSL 里输一次
    // 密码，不卡死等输入（stdin 已关）。
    format!(
        "export DEBIAN_FRONTEND=noninteractive; \
         (sudo -n apt-get update -qq && sudo -n apt-get install -y -qq {pkgs}) \
         || (apt-get update -qq && apt-get install -y -qq {pkgs}) \
         || echo MEMCHAIN_NEED_SUDO_PASSWORD"
    )
}

/// 命令自动路由：Linux 工具/bash 语法且有 WSL → WSL；
/// Windows 命令/路径 → 本机；其余本机（python 脚本等两边都行，
/// 本机附件路径直达）。显式 shell 参数优先。
pub fn route_command(
    command: &str,
    want: ShellRoute,
    wsl_distro: Option<&str>,
) -> (ShellRoute, String) {
    match want {
        ShellRoute::Wsl => {
            if wsl_distro.is_some() {
                (ShellRoute::Wsl, "显式选 WSL".into())
            } else {
                (ShellRoute::Native, "显式选 WSL 但本机无 WSL 发行版，退回本机并明示".into())
            }
        }
        ShellRoute::Native => (ShellRoute::Native, "显式选本机".into()),
        ShellRoute::Auto => {
            if wsl_distro.is_none() {
                return (ShellRoute::Native, "无 WSL，本机原生".into());
            }
            let first = command
                .trim()
                .trim_start_matches("sudo ")
                .split(|c: char| c.is_whitespace() || c == ';' || c == '|')
                .next()
                .unwrap_or("")
                .rsplit(['/', '\\'])
                .next()
                .unwrap_or("");
            let win_cmd = matches!(
                first.to_ascii_lowercase().as_str(),
                "cmd" | "powershell" | "pwsh" | "winget" | "where" | "dir"
                    | "type" | "copy" | "del" | "tasklist" | "taskkill"
                    | "reg" | "sc" | "net" | "ipconfig" | "wsl"
            ) || command.contains(":\\")
                || command.to_ascii_lowercase().contains(".exe");
            if win_cmd {
                return (ShellRoute::Native, "Windows 命令走本机".into());
            }
            let bash_syntax = command.contains("&&")
                || command.contains("||")
                || command.contains("$(")
                || command.contains("2>/dev/null")
                || command.contains("/dev/")
                || command.trim_start().starts_with("./");
            let linux_tool = tool_spec(first)
                .map(|s| s.linux_first)
                .unwrap_or(false)
                || matches!(
                    first,
                    "bash" | "sh" | "ls" | "cat" | "grep" | "sed" | "awk"
                        | "chmod" | "chown" | "head" | "tail" | "find"
                        | "tar" | "gzip" | "xxd" | "od" | "hexdump"
                        | "base64" | "md5sum" | "sha256sum" | "apt"
                        | "apt-get" | "dpkg" | "uname" | "id" | "env"
                );
            if linux_tool || bash_syntax {
                (ShellRoute::Wsl, format!("Linux 工具/bash 语法走 WSL（{first}）"))
            } else {
                (ShellRoute::Native, "通用命令走本机".into())
            }
        }
    }
}

/// 从失败输出解析缺失工具名（command not found / 不是内部
/// 或外部命令 / No such file or directory 形态），供自动
/// 部署后重试。解析不出返回 None，不猜。
pub fn missing_tool_from_output(stdout: &str, stderr: &str) -> Option<String> {
    let text = format!("{stdout}\n{stderr}");
    for line in text.lines() {
        let l = line.trim();
        // bash: gdb: command not found / sh: 1: gdb: not found
        if let Some(idx) = l.find(": command not found") {
            if let Some(name) = l[..idx].rsplit([':', ' ']).next() {
                let name = name.trim();
                if !name.is_empty() {
                    return Some(name.to_string());
                }
            }
        }
        if l.ends_with(": not found") && !l.contains("No such") {
            if let Some(name) = l[..l.len() - ": not found".len()]
                .rsplit([':', ' '])
                .next()
            {
                let name = name.trim();
                if !name.is_empty() && name.chars().all(|c| {
                    c.is_ascii_alphanumeric() || "-_+.".contains(c)
                }) {
                    return Some(name.to_string());
                }
            }
        }
        // cmd: 'gdb' 不是内部或外部命令，也不是可运行的程序
        if l.contains("不是内部或外部命令") {
            if let Some(start) = l.find('\'').or_else(|| l.find('"')) {
                let rest = &l[start + 1..];
                if let Some(end) = rest.find(['\'', '"']) {
                    let name = rest[..end].trim();
                    if !name.is_empty() {
                        return Some(name.to_string());
                    }
                }
            }
        }
        // python: ModuleNotFoundError: No module named 'pwn'
        if l.contains("ModuleNotFoundError") || l.contains("No module named") {
            if let Some(start) = l.rfind('\'') {
                let head = &l[..start];
                if let Some(s2) = head.rfind('\'') {
                    let name = head[s2 + 1..].split('.').next().unwrap_or("");
                    if !name.is_empty() {
                        return Some(name.to_string());
                    }
                }
            }
        }
    }
    None
}

/// 解析 `wsl -l -v` 输出（已解码文本）：返回 (发行版, 是否默认)。
/// 跳过表头与 docker-desktop 等系统发行版不算可用 Linux 环境。
pub fn parse_wsl_list(text: &str) -> Vec<(String, bool)> {
    let mut out = Vec::new();
    for line in text.lines() {
        let l = line.trim().trim_start_matches('\u{feff}');
        if l.is_empty()
            || l.to_ascii_uppercase().starts_with("NAME")
            || l.starts_with("Windows")
            || l.contains("没有已安装")
            || l.to_ascii_lowercase().contains("no installed")
        {
            continue;
        }
        let is_default = l.starts_with('*');
        let body = l.trim_start_matches('*').trim();
        let name = body.split_whitespace().next().unwrap_or("");
        if name.is_empty()
            || name.eq_ignore_ascii_case("docker-desktop")
            || name.eq_ignore_ascii_case("docker-desktop-data")
        {
            continue;
        }
        out.push((name.to_string(), is_default));
    }
    out
}

/// wsl.exe 重定向输出常为 UTF-16LE：按 BOM/零字节密度解码。
pub fn decode_wsl_output(bytes: &[u8]) -> String {
    if bytes.starts_with(&[0xFF, 0xFE]) {
        let units: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        return String::from_utf16_lossy(&units);
    }
    let zeros = bytes.iter().filter(|b| **b == 0).count();
    if !bytes.is_empty() && zeros * 4 > bytes.len() {
        let units: Vec<u16> = bytes
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        return String::from_utf16_lossy(&units);
    }
    String::from_utf8_lossy(bytes).into_owned()
}

/// WSL 内执行命令拼装（Windows 宿主）：wsl -d <distro>
/// --cd <cwd> -- bash -lc '<cmd>'。单引号转义防破壳。
pub fn wsl_wrap(distro: &str, cwd_windows: Option<&str>, command: &str) -> String {
    let esc = command.replace('\'', "'\\''");
    match cwd_windows {
        Some(cwd) if !cwd.is_empty() => format!(
            "wsl.exe -d {distro} --cd \"{cwd}\" -- bash -lc '{esc}'"
        ),
        _ => format!("wsl.exe -d {distro} -- bash -lc '{esc}'"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plan_prefers_wsl_apt_for_linux_tools() {
        let p = plan_install("gdb", Some("Ubuntu"), true);
        assert_eq!(p.route, "wsl-apt");
        assert!(p.command.contains("apt-get install -y -qq gdb"));
        let p = plan_install("pwn", Some("Ubuntu"), true);
        assert_eq!(p.route, "wsl-pip");
        assert!(p.command.contains("pwntools"));
        // 无 WSL：winget / 本机 pip / 明说 none
        assert_eq!(plan_install("nmap", None, true).route, "winget");
        assert_eq!(plan_install("z3", None, true).route, "native-pip");
        let none = plan_install("gdb", None, true);
        assert_eq!(none.route, "none");
        assert!(none.why.contains("WSL"));
        // 目录外 + WSL：apt 同名试
        assert_eq!(plan_install("foo-tool", Some("Ubuntu"), true).route, "wsl-apt");
    }

    #[test]
    fn route_auto_picks_wsl_for_linux_native_for_windows() {
        assert_eq!(
            route_command("gdb -q ./chall", ShellRoute::Auto, Some("Ubuntu")).0,
            ShellRoute::Wsl
        );
        assert_eq!(
            route_command("strings chall | head", ShellRoute::Auto, Some("Ubuntu")).0,
            ShellRoute::Wsl
        );
        assert_eq!(
            route_command("winget list", ShellRoute::Auto, Some("Ubuntu")).0,
            ShellRoute::Native
        );
        assert_eq!(
            route_command("python solve.py", ShellRoute::Auto, Some("Ubuntu")).0,
            ShellRoute::Native
        );
        assert_eq!(
            route_command("gdb -q ./chall", ShellRoute::Auto, None).0,
            ShellRoute::Native
        );
        // 显式 WSL 无发行版明示退回
        let (r, why) = route_command("ls", ShellRoute::Wsl, None);
        assert_eq!(r, ShellRoute::Native);
        assert!(why.contains("无 WSL"));
    }

    #[test]
    fn missing_tool_parsed_from_real_errors() {
        assert_eq!(
            missing_tool_from_output("", "bash: gdb: command not found"),
            Some("gdb".into())
        );
        assert_eq!(
            missing_tool_from_output("", "sh: 1: checksec: not found"),
            Some("checksec".into())
        );
        assert_eq!(
            missing_tool_from_output(
                "",
                "'sqlmap' 不是内部或外部命令，也不是可运行的程序"
            ),
            Some("sqlmap".into())
        );
        assert_eq!(
            missing_tool_from_output(
                "",
                "ModuleNotFoundError: No module named 'pwn'"
            ),
            Some("pwn".into())
        );
        assert_eq!(missing_tool_from_output("ok", ""), None);
    }

    #[test]
    fn wsl_list_parse_and_utf16_decode() {
        let text = "  NAME      STATE     VERSION\n* Ubuntu    Running   2\n  docker-desktop  Stopped  2\n  Debian    Stopped   2\n";
        let v = parse_wsl_list(text);
        assert_eq!(v, vec![("Ubuntu".into(), true), ("Debian".into(), false)]);
        let mut bytes = vec![0xFF, 0xFE];
        for u in "Ubuntu".encode_utf16() {
            bytes.extend_from_slice(&u.to_le_bytes());
        }
        assert_eq!(decode_wsl_output(&bytes), "Ubuntu");
        assert!(wsl_wrap("Ubuntu", Some("C:\\ws"), "echo 'x'")
            .contains("bash -lc 'echo '\\''x'\\'''"));
    }
}
