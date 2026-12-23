//! DSH 插件兼容实测（由 tests/plugin-dsh-compat.mjs 等价迁移）：
//! 构造官方风格 bundle（package.json 声明 dsh.bundle +
//! cordis.patch.yml + dist 入口 apply(ctx)），走本地目录导入 /
//! .tgz 真解包导入 → 校验 → 启停 → 作用域收窄与扩权拒绝 →
//! 沙箱注册工具 → 分类/来源落库筛选，全程经 memchain-core op
//! （plugins.importLocal/importTarball/scope/spec、
//! plugins.list/create/patch/delete），不经 sidecar。

mod common;

use common::{b64, make_tgz, Core, Ctx, TempDir};
use serde_json::{json, Value};
use std::path::Path;

const PATCH: &str = "- id: demo\n  name: '@scope/dsh-plugin-demo'\n  config:\n    prefix: hi\n- id: demo-extra\n  disabled: true\n";
const BUNDLE: &str = "module.exports = {\n  name: 'demo',\n  inject: ['tools'],\n  apply(ctx) {\n    ctx.tools.register({ name: 'demo-echo', desc: '演示回声' });\n    ctx.log('demo loaded');\n  },\n};";

fn manifest() -> Value {
    json!({
        "name": "@scope/dsh-plugin-demo", "version": "1.2.0",
        "description": "演示插件",
        "dsh": { "bundle": "dist/index.js", "category": "Tools",
                 "permissions": ["tools.register", "log"] }
    })
}

fn demo_tgz() -> Vec<u8> {
    make_tgz(&[
        (
            "package/package.json",
            b'0',
            manifest().to_string().as_bytes(),
        ),
        ("package/cordis.patch.yml", b'0', PATCH.as_bytes()),
        ("package/dist/index.js", b'0', BUNDLE.as_bytes()),
    ])
}

#[test]
fn dsh_plugin_compat_end_to_end() {
    let tmp = TempDir::new("plugin-dsh-compat");
    let bundle_dir = tmp.join("demo-plugin");
    std::fs::create_dir_all(bundle_dir.join("dist")).unwrap();
    std::fs::write(
        bundle_dir.join("package.json"),
        serde_json::to_string_pretty(&manifest()).unwrap(),
    )
    .unwrap();
    std::fs::write(bundle_dir.join("cordis.patch.yml"), PATCH).unwrap();
    std::fs::write(bundle_dir.join("dist/index.js"), BUNDLE).unwrap();
    let tgz_path = tmp.join("demo.tgz");
    std::fs::write(&tgz_path, demo_tgz()).unwrap();

    let mut core = Core::spawn(tmp.path(), Ctx::DbOnly);

    // ---- spec 解析（GitHub #ref） ----
    let r = core.op("health");
    let ops: Vec<&str> = r.body["ops"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(
        r.ok()
            && [
                "plugins.importLocal",
                "plugins.importTarball",
                "plugins.scope",
                "plugin.spec"
            ]
            .iter()
            .all(|op| ops.contains(op)),
        "health 含新 op: {}",
        r.body
    );
    let r = core.op_body("plugin.spec", json!({ "spec": "github:owner/repo#v1.2.0" }));
    assert!(
        r.ok()
            && r.body["ref"] == "v1.2.0"
            && r.body["rawUrl"]
                == "https://raw.githubusercontent.com/owner/repo/v1.2.0/package.json"
            && r.body["source"] == "github:owner/repo#v1.2.0",
        "github spec #ref 解析: {}",
        r.body
    );
    let r = core.op_body(
        "plugin.spec",
        json!({ "spec": "github:o/r#feat/x:packages/demo" }),
    );
    assert!(
        r.ok()
            && r.body["ref"] == "feat/x"
            && r.body["subdir"] == "packages/demo"
            && r.body["rawUrl"]
                .as_str()
                .unwrap()
                .ends_with("/feat/x/packages/demo/package.json"),
        "github spec 分支斜杠+子目录: {}",
        r.body
    );
    let r = core.op_body("plugin.spec", json!({ "spec": "github:o/r#semver:^1.0.0" }));
    assert!(
        !r.ok() && r.hint().contains("semver"),
        "github spec semver ref 明确拒: {}",
        r.hint()
    );
    let r = core.op_body("plugin.spec", json!({ "spec": "github:o/r#../evil" }));
    assert!(!r.ok(), "github spec 穿越 ref 拒: {}", r.hint());

    // ---- 本地目录真导入 ----
    let bundle_str = bundle_dir.to_string_lossy().to_string();
    let r = core.op_body("plugins.importLocal", json!({ "path": bundle_str }));
    assert!(
        r.ok()
            && r.body["name"] == "@scope/dsh-plugin-demo"
            && r.body["version"] == "1.2.0"
            && r.body["category"] == "Tools"
            && r.body["source"] == "local",
        "本地目录导入校验通过: {}",
        r.body
    );
    let patch = r.body["patchEntries"].as_array().unwrap();
    assert!(
        patch.len() == 2
            && patch[0]["id"] == "demo"
            && patch[0]["configKeys"]
                .as_array()
                .unwrap()
                .iter()
                .any(|k| k == "prefix")
            && patch[1]["disabled"] == true,
        "cordis.patch.yml 解析 2 条: {}",
        r.body["patchEntries"]
    );
    assert!(
        r.body["tools"].as_array().unwrap().len() == 1 && r.body["tools"][0]["name"] == "demo-echo",
        "沙箱 apply(ctx) 注册工具: {}",
        r.body["tools"]
    );
    assert_eq!(
        r.body["installDir"].as_str().unwrap(),
        bundle_str,
        "install_dir 记原目录"
    );

    // 缺 patch 的目录拒
    let no_patch = tmp.join("no-patch");
    std::fs::create_dir_all(no_patch.join("dist")).unwrap();
    std::fs::write(no_patch.join("package.json"), manifest().to_string()).unwrap();
    std::fs::write(no_patch.join("dist/index.js"), BUNDLE).unwrap();
    let r = core.op_body(
        "plugins.importLocal",
        json!({ "path": no_patch.to_string_lossy() }),
    );
    assert!(
        !r.ok() && r.hint().contains("cordis.patch.yml"),
        "本地目录缺 cordis.patch.yml 拒: {}",
        r.hint()
    );

    // ---- 分类/来源落库 + 筛选 ----
    let r = core.op("plugins.list");
    let demo = r.body["plugins"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["name"] == "@scope/dsh-plugin-demo")
        .expect("list 含 demo")
        .clone();
    assert!(
        demo["category"] == "Tools"
            && demo["source"] == "local"
            && demo["scope"].is_null()
            && demo["install_dir"] == bundle_str.as_str()
            && demo["enabled"] == 1,
        "list 带 category/source/scope/install_dir: {demo}"
    );
    let r = core.op_body("plugins.list", json!({ "category": "Tools" }));
    assert_eq!(
        r.body["plugins"].as_array().unwrap().len(),
        1,
        "按分类筛选命中"
    );
    let r = core.op_body("plugins.list", json!({ "category": "Web" }));
    assert_eq!(
        r.body["plugins"].as_array().unwrap().len(),
        0,
        "按分类筛选不命中为空"
    );
    let r = core.op_body("plugins.list", json!({ "source": "local" }));
    assert_eq!(
        r.body["plugins"].as_array().unwrap().len(),
        1,
        "按来源筛选命中"
    );

    // ---- 作用域：收窄 / 扩权拒绝 / scope-only 不误停用 ----
    let r = core.op_body(
        "plugins.patch",
        json!({ "name": "@scope/dsh-plugin-demo", "scope": ["c1", "c2"] }),
    );
    assert!(
        r.ok() && r.body["enabled"] == true && r.body["scope"] == json!(["c1", "c2"]),
        "PATCH 只改作用域不误停用: {}",
        r.body
    );
    let r = core.op_body(
        "plugins.scope",
        json!({
        "name": "@scope/dsh-plugin-demo", "parentScope": ["c1", "c2"], "scope": ["c1"] }),
    );
    assert!(
        r.ok() && r.body["scope"] == json!(["c1"]),
        "父作用域内收窄放行: {}",
        r.body
    );
    let r = core.op_body(
        "plugins.scope",
        json!({
        "name": "@scope/dsh-plugin-demo", "parentScope": ["c1", "c2"], "scope": ["c1", "c3"] }),
    );
    assert!(
        !r.ok() && r.hint().contains("只能缩小不能扩大") && r.hint().contains("c3"),
        "扩权（c3 越界）拒绝: {}",
        r.hint()
    );
    let r = core.op("plugins.list");
    assert_eq!(
        r.body["plugins"][0]["scope"],
        json!(["c1"]),
        "扩权拒绝后原作用域不动"
    );
    let r = core.op_body(
        "plugins.scope",
        json!({
        "name": "@scope/dsh-plugin-demo", "parentScope": ["c1"], "scope": null }),
    );
    assert!(
        !r.ok() && r.hint().contains("只能缩小"),
        "子作用域扩到全部对话拒绝: {}",
        r.hint()
    );
    let r = core.op_body("plugins.scope", json!({ "name": "ghost", "scope": ["c1"] }));
    assert!(
        !r.ok() && r.status == 404,
        "不存在插件设作用域 404: {}",
        r.hint()
    );

    // ---- 启停 ----
    let r = core.op_body(
        "plugins.patch",
        json!({ "name": "@scope/dsh-plugin-demo", "enabled": false }),
    );
    assert!(r.ok() && r.body["enabled"] == false, "停用: {}", r.body);
    let r = core.op("plugins.list");
    assert_eq!(r.body["plugins"][0]["enabled"], 0, "停用落库");

    // ---- .tgz 真解包导入（重装：enabled/scope 保留） ----
    let r = core.op_body(
        "plugins.importTarball",
        json!({ "path": tgz_path.to_string_lossy() }),
    );
    assert!(
        r.ok()
            && r.body["name"] == "@scope/dsh-plugin-demo"
            && r.body["source"] == "tarball"
            && r.body["tools"][0]["name"] == "demo-echo"
            && r.body["files"]
                .as_array()
                .unwrap()
                .iter()
                .any(|f| f == "dist/index.js"),
        "tgz 解包导入校验通过: {}",
        r.body
    );
    let install_dir = r.body["installDir"].as_str().unwrap().to_string();
    assert!(
        Path::new(&install_dir).join("package.json").exists()
            && Path::new(&install_dir).join("cordis.patch.yml").exists(),
        "tgz 解包落盘 plugins/<包名>: {install_dir}"
    );
    let r = core.op("plugins.list");
    let p0 = &r.body["plugins"][0];
    assert!(
        p0["enabled"] == 0 && p0["scope"] == json!(["c1"]) && p0["source"] == "tarball",
        "tgz 重装不复活停用、不重置作用域、来源更新: {p0}"
    );

    // base64 形态 + 显式 destDir
    let dest2 = tmp.join("unpacked2");
    let r = core.op_body(
        "plugins.importTarball",
        json!({
        "dataBase64": b64(&demo_tgz()), "destDir": dest2.to_string_lossy(),
        "source": "tarball:demo.tgz" }),
    );
    assert!(
        r.ok() && dest2.join("dist/index.js").exists(),
        "tgz base64 导入: {}",
        r.hint()
    );

    // ---- 恶意/坏包拒绝 ----
    let evil: Vec<(&str, Vec<u8>, &str)> = vec![
        (
            "穿越条目",
            make_tgz(&[("../evil.js", b'0', b"x")]),
            "不安全",
        ),
        (
            "绝对路径条目",
            make_tgz(&[("/abs/evil.js", b'0', b"x")]),
            "不安全",
        ),
        (
            "符号链接条目",
            make_tgz(&[("package/link.js", b'2', b"")]),
            "符号链接",
        ),
        (
            "重复路径",
            make_tgz(&[("package/a.js", b'0', b"1"), ("package/a.js", b'0', b"2")]),
            "重复",
        ),
        (
            "缺 cordis.patch.yml",
            make_tgz(&[
                (
                    "package/package.json",
                    b'0',
                    manifest().to_string().as_bytes(),
                ),
                ("package/dist/index.js", b'0', BUNDLE.as_bytes()),
            ]),
            "cordis.patch.yml",
        ),
        (
            "缺 dsh.bundle",
            make_tgz(&[
                ("package/package.json", b'0', br#"{"name":"plain"}"#),
                ("package/cordis.patch.yml", b'0', PATCH.as_bytes()),
            ]),
            "dsh.bundle",
        ),
        (
            "bundle 无 apply",
            make_tgz(&[
                (
                    "package/package.json",
                    b'0',
                    manifest().to_string().as_bytes(),
                ),
                ("package/cordis.patch.yml", b'0', PATCH.as_bytes()),
                ("package/dist/index.js", b'0', b"module.exports = {};"),
            ]),
            "apply",
        ),
    ];
    for (label, bytes, pattern) in evil {
        let dest = tmp.join(&format!("evil-{label}"));
        let r = core.op_body(
            "plugins.importTarball",
            json!({
            "dataBase64": b64(&bytes), "destDir": dest.to_string_lossy() }),
        );
        assert!(
            !r.ok() && r.hint().contains(pattern),
            "坏包拒绝：{label}: {}",
            r.hint()
        );
        assert!(!dest.exists(), "坏包不留解包目录：{label}");
    }
    let r = core.op_body(
        "plugins.importTarball",
        json!({
        "dataBase64": b64(b"not gzip"), "destDir": tmp.str_path("evil-gz") }),
    );
    assert!(
        !r.ok() && r.hint().contains("gzip"),
        "非 gzip 拒绝: {}",
        r.hint()
    );

    // ---- plugins.create 分类/来源/权限 ----
    let r = core.op_body(
        "plugins.create",
        json!({
        "manifest": { "name": "gh-plugin", "version": "0.1.0",
                      "dsh": { "bundle": "index.js", "category": "Web" } },
        "source": "github:owner/repo#v0.1.0" }),
    );
    assert!(
        r.ok() && r.body["category"] == "Web" && r.body["source"] == "github:owner/repo#v0.1.0",
        "create 落 category（manifest）+ source（body）: {}",
        r.body
    );
    let r = core.op_body("plugins.list", json!({ "category": "Web" }));
    assert!(
        r.body["plugins"].as_array().unwrap().len() == 1
            && r.body["plugins"][0]["name"] == "gh-plugin",
        "create 后按分类筛选"
    );
    let r = core.op_body(
        "plugins.create",
        json!({
        "manifest": { "name": "evil-perm", "version": "1.0.0",
                      "dsh": { "bundle": "index.js", "permissions": ["fs.write"] } } }),
    );
    assert!(
        !r.ok() && r.hint().contains("未授权"),
        "声明危险权限拒绝登记: {}",
        r.hint()
    );

    // ---- 启用回 + 卸载 ----
    let r = core.op_body(
        "plugins.patch",
        json!({ "name": "@scope/dsh-plugin-demo", "enabled": true }),
    );
    assert!(r.ok() && r.body["enabled"] == true, "重新启用: {}", r.body);
    let r = core.call(json!({ "op": "plugins.delete", "name": "gh-plugin" }));
    assert!(r.ok(), "卸载: {}", r.body);
    let r = core.op("plugins.list");
    assert!(
        r.body["plugins"].as_array().unwrap().len() == 1
            && r.body["plugins"][0]["name"] == "@scope/dsh-plugin-demo",
        "卸载后只剩 demo"
    );
}
