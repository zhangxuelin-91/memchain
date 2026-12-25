//! DSH 热门精选真装验证 harness（本地手动跑，不进发布包）：
//! 对前端 PluginsPanel `DSH_HOT` 的 10 条精选，逐条走与
//! memchain-core 安装路由相同的链路——npm: fetch_npm_tarball
//! （registry 解析 + sha512 integrity）→ inspect_tgz；
//! git: parse_github_spec → fetch_github_archive →
//! inspect_archive。inspect 内含解包防穿越、manifest/
//! dsh.bundle/cordis.patch.yml 校验、bundle 入口存在性、
//! QuickJS 沙箱真跑 apply(ctx) 注册工具。解包落点在
//! 系统临时目录 memchain-dsh-verify/ 下，不登记、不落库。
//!
//! 用法：cargo run -p memchain-plugin --example dsh_hot_verify [名称子串过滤]
//! 每条输出一行结果；装不了的在 stage 字段标明卡在下载还是校验/沙箱。

use std::path::PathBuf;
use std::time::Instant;

/// (展示名, kind, spec) 与 app/src/components/PluginsPanel.tsx DSH_HOT 同步。
const DSH_HOT: &[(&str, &str, &str)] = &[
    ("dsh-market", "npm", "dshmarket"),
    ("modlens", "npm", "@liustack/modlens"),
    ("dsh-at-file", "git", "omdsh-dev/dsh-at-file"),
    ("dsh-web-search-pro", "npm", "dsh-web-search-pro"),
    ("OpenViking 长期记忆", "npm", "@openviking/dsh-memory-plugin"),
    ("dsh-cost-meter", "git", "Han-1413141/dsh-cost-meter"),
    ("dsh-session-library", "npm", "@huakirax/dsh-session-library"),
    ("dsh-web-all", "npm", "dsh-web-all"),
    ("dsh-better-sidebar", "git", "omdsh-dev/DSH-better-sidebar"),
    ("dsh-context", "npm", "dsh-context"),
];

/// 手工拼 ustar + gzip（同 bundle 测试口径），供 --local 合成包。
fn make_tgz(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let mut tar = Vec::new();
    for (name, body) in entries {
        let mut header = [0u8; 512];
        header[..name.len()].copy_from_slice(name.as_bytes());
        header[100..108].copy_from_slice(b"0000644\0");
        let size = format!("{:011o}\0", body.len());
        header[124..136].copy_from_slice(size.as_bytes());
        header[156] = b'0';
        header[257..263].copy_from_slice(b"ustar\0");
        header[263..265].copy_from_slice(b"00");
        for b in &mut header[148..156] {
            *b = b' ';
        }
        let sum: u64 = header.iter().map(|&b| b as u64).sum();
        header[148..156].copy_from_slice(format!("{sum:06o}\0 ").as_bytes());
        tar.extend_from_slice(&header);
        tar.extend_from_slice(body);
        let pad = (512 - body.len() % 512) % 512;
        tar.extend(std::iter::repeat_n(0u8, pad));
    }
    tar.extend(std::iter::repeat_n(0u8, 1024));
    let mut gz = Vec::new();
    {
        use std::io::Write;
        let mut enc =
            flate2::write::GzEncoder::new(&mut gz, flate2::Compression::default());
        enc.write_all(&tar).unwrap();
        enc.finish().unwrap();
    }
    gz
}

/// --local：不联网，逐条验证 spec 解析 + 下载 URL 构造，并按该
/// kind 的真实归档形态（npm `package/` 前缀 / GitHub `repo-HEAD/`
/// 前缀）合成同名 bundle，走 inspect（解包/校验/沙箱）+ 注册表
/// 登记 + 作用域门控。证明导入链路对每条精选的形态都通；
/// 真实包字节的下载验证需联网模式（无参数运行）。
fn run_local() {
    let base = std::env::temp_dir().join("memchain-dsh-verify-local");
    let mut registry = memchain_plugin::PluginRegistry::new();
    let mut ok = 0usize;
    for (name, kind, spec) in DSH_HOT {
        let (pkg_name, prefix, url) = if *kind == "npm" {
            match memchain_plugin::parse_npm_spec(spec) {
                Ok((n, _)) => (
                    n.clone(),
                    "package".to_string(),
                    format!(
                        "{}/{}",
                        memchain_plugin::DEFAULT_NPM_REGISTRY,
                        n.replace('/', "%2f")
                    ),
                ),
                Err(e) => {
                    println!("FAIL {name} stage=spec-parse err={e}");
                    continue;
                }
            }
        } else {
            match memchain_plugin::parse_github_spec(spec) {
                Ok(gs) => (
                    gs.repo.clone(),
                    format!("{}-HEAD", gs.repo),
                    gs.archive_url(),
                ),
                Err(e) => {
                    println!("FAIL {name} stage=spec-parse err={e}");
                    continue;
                }
            }
        };
        let manifest = format!(
            "{{\"name\":\"{pkg_name}\",\"version\":\"0.0.0-local\",\"dsh\":{{\"bundle\":\"dist/index.js\",\"category\":\"Tools\",\"permissions\":[\"tools.register\",\"log\"]}}}}"
        );
        let patch = format!("- id: local\n  name: '{pkg_name}'\n");
        let bundle = "module.exports.apply=(ctx)=>{ctx.log('local verify');\
                      ctx.tools.register({name:'local-echo',desc:'本地验证工具'});};";
        let tgz = make_tgz(&[
            (&format!("{prefix}/package.json"), manifest.as_bytes()),
            (&format!("{prefix}/cordis.patch.yml"), patch.as_bytes()),
            (&format!("{prefix}/dist/index.js"), bundle.as_bytes()),
        ]);
        let dest = base.join(spec.replace(['/', '@'], "_"));
        let _ = std::fs::remove_dir_all(&dest);
        let inspected = if *kind == "npm" {
            memchain_plugin::inspect_tgz(&tgz, &dest)
        } else {
            memchain_plugin::inspect_archive(&tgz, &dest, None)
        };
        match inspected {
            Ok(insp) => {
                let outcome = registry.install_from(
                    insp.validated.clone(),
                    1_700_000_000,
                    &format!("{kind}:{spec}"),
                );
                let usable = registry
                    .get(&insp.validated.name)
                    .map(|r| r.usable_in("conv-local"))
                    .unwrap_or(false);
                if outcome.created && usable && insp.tools.len() == 1 {
                    ok += 1;
                    println!(
                        "OK {name} kind={kind} spec={spec} url={url} pkg={} tools={:?} registry=created usable=true",
                        insp.validated.name,
                        insp.tools.iter().map(|t| t.name.as_str()).collect::<Vec<_>>()
                    );
                } else {
                    println!("FAIL {name} stage=registry created={} usable={usable} tools={}", outcome.created, insp.tools.len());
                }
            }
            Err(e) => println!("FAIL {name} kind={kind} spec={spec} stage=inspect/sandbox err={e}"),
        }
    }
    // 负例：bundle 抛错必须拒登记且清掉解包目录；缺 dsh.bundle 必须拒。
    let bad_manifest = "{\"name\":\"bad\",\"version\":\"1.0.0\",\"dsh\":{\"bundle\":\"dist/index.js\"}}";
    let bad = make_tgz(&[
        ("package/package.json", bad_manifest.as_bytes()),
        ("package/cordis.patch.yml", b"- id: bad\n  name: bad\n"),
        ("package/dist/index.js", b"module.exports.apply=()=>{throw new Error('boom')};"),
    ]);
    let bad_dest = base.join("bad-throw");
    let _ = std::fs::remove_dir_all(&bad_dest);
    let bad_res = memchain_plugin::inspect_tgz(&bad, &bad_dest);
    println!(
        "NEG bundle-throws rejected={} dest_cleaned={} err={}",
        bad_res.is_err(),
        !bad_dest.exists(),
        bad_res.err().unwrap_or_default()
    );
    let plain = make_tgz(&[
        ("package/package.json", b"{\"name\":\"plain\",\"version\":\"1.0.0\"}"),
        ("package/cordis.patch.yml", b"- id: plain\n  name: plain\n"),
        ("package/index.js", b"module.exports.apply=()=>{};"),
    ]);
    let plain_dest = base.join("plain-no-dsh");
    let _ = std::fs::remove_dir_all(&plain_dest);
    let plain_res = memchain_plugin::inspect_tgz(&plain, &plain_dest);
    println!(
        "NEG missing-dsh-bundle rejected={} dest_cleaned={} err={}",
        plain_res.is_err(),
        !plain_dest.exists(),
        plain_res.err().unwrap_or_default()
    );
    println!("SUMMARY local ok={ok}/{} registry_len={}", DSH_HOT.len(), registry.len());
}

fn main() {
    if std::env::args().nth(1).as_deref() == Some("--local") {
        run_local();
        return;
    }
    let filter = std::env::args().nth(1).unwrap_or_default();
    let base = std::env::temp_dir().join("memchain-dsh-verify");
    let mut ok = 0usize;
    let mut total = 0usize;
    for (name, kind, spec) in DSH_HOT {
        if !filter.is_empty() && !name.contains(&filter) && !spec.contains(&filter) {
            continue;
        }
        total += 1;
        let t0 = Instant::now();
        let dest: PathBuf = base.join(spec.replace(['/', '@'], "_"));
        let _ = std::fs::remove_dir_all(&dest);
        // 阶段 1：真下载（npm 带 integrity 校验）
        let downloaded: Result<(Vec<u8>, String), String> = if *kind == "npm" {
            memchain_plugin::fetch_npm_tarball(spec, None).map(|dl| {
                (
                    dl.bytes,
                    format!(
                        "version={} integrity_verified={} tarball={}",
                        dl.version, dl.integrity_verified, dl.tarball_url
                    ),
                )
            })
        } else {
            match memchain_plugin::parse_github_spec(spec) {
                Ok(gs) => memchain_plugin::fetch_github_archive(&gs, None)
                    .map(|b| (b, format!("archive={}", gs.archive_url()))),
                Err(e) => Err(e),
            }
        };
        let (bytes, dl_info) = match downloaded {
            Ok(v) => v,
            Err(e) => {
                println!(
                    "FAIL {name} kind={kind} spec={spec} stage=download ms={} err={e}",
                    t0.elapsed().as_millis()
                );
                continue;
            }
        };
        let nbytes = bytes.len();
        // 阶段 2：解包 + bundle 校验 + 沙箱真加载（与 core 安装路由同口径）
        let inspected = if *kind == "npm" {
            memchain_plugin::inspect_tgz(&bytes, &dest)
        } else {
            let subdir = memchain_plugin::parse_github_spec(spec)
                .ok()
                .and_then(|gs| gs.subdir);
            memchain_plugin::inspect_archive(&bytes, &dest, subdir.as_deref())
        };
        match inspected {
            Ok(insp) => {
                ok += 1;
                let tools: Vec<&str> = insp.tools.iter().map(|t| t.name.as_str()).collect();
                println!(
                    "OK {name} kind={kind} spec={spec} bytes={nbytes} ms={} {dl_info} \
                     pkg={}@{} bundle={} patch_entries={} tools={} {:?} has_client={} files={}",
                    t0.elapsed().as_millis(),
                    insp.validated.name,
                    insp.validated.version,
                    insp.bundle_rel,
                    insp.patch_entries.len(),
                    tools.len(),
                    &tools[..tools.len().min(8)],
                    insp.has_client,
                    insp.files.len(),
                );
            }
            Err(e) => {
                println!(
                    "FAIL {name} kind={kind} spec={spec} stage=inspect/sandbox bytes={nbytes} ms={} {dl_info} err={e}",
                    t0.elapsed().as_millis()
                );
            }
        }
    }
    println!("SUMMARY ok={ok}/{total} dest={}", base.display());
}
