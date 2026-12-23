//! 插件真下载 + 双面 client + Cordis profile 端到端实测
//! （由 tests/plugin-download-profile.mjs 等价迁移）：本地 mock
//! npm registry / GitHub codeload（127.0.0.1 随机端口），走
//! memchain-core op plugins.importNpm/importGithub/client/
//! profile.get/put/loadProfile 全链，不碰外网。

mod common;

use common::{b64, make_tgz, Core, Ctx, HttpResponse, MockHttp, TempDir};
use serde_json::{json, Value};
use sha2::Digest;
use std::path::Path;

const MANIFEST: &str = r#"{"name":"@scope/dsh-plugin-dual","version":"2.0.0","description":"双面演示","dsh":{"bundle":"dist/index.js","client":"dist/client.js","category":"Tools","permissions":["tools.register","log"]}}"#;
const PATCH: &str = "- id: dual\n  name: '@scope/dsh-plugin-dual'\n  config:\n    prefix: base-\n";
const BUNDLE: &str = "module.exports = {\n  inject: ['tools', 'settings'],\n  apply(ctx) {\n    const ns = ctx.settings.namespace('dual');\n    const n = (ns.get('count', 0) || 0) + 1;\n    ns.set('count', n);\n    ctx.tools.register({ name: ctx.config.prefix + 'echo', desc: 'count=' + n });\n    ctx.effect(() => ctx.log('dual disposed'));\n  },\n};";
const CLIENT: &str = "module.exports = { apply(ctx) {\n  ctx.ui.register({ slot: 'plugins.panel', title: '双面演示',\n    html: '<p>dual client ui</p>' });\n} };";

#[test]
fn plugin_download_and_profile_end_to_end() {
    // npm tarball（package/ 前缀）与 GitHub archive（repo-ref/ 前缀+子目录）
    let npm_tgz = make_tgz(&[
        ("package/package.json", b'0', MANIFEST.as_bytes()),
        ("package/cordis.patch.yml", b'0', PATCH.as_bytes()),
        ("package/dist/index.js", b'0', BUNDLE.as_bytes()),
        ("package/dist/client.js", b'0', CLIENT.as_bytes()),
    ]);
    let gh_tgz = make_tgz(&[
        ("repo-main/README.md", b'0', b"hi"),
        (
            "repo-main/packages/dual/package.json",
            b'0',
            MANIFEST.as_bytes(),
        ),
        (
            "repo-main/packages/dual/cordis.patch.yml",
            b'0',
            PATCH.as_bytes(),
        ),
        (
            "repo-main/packages/dual/dist/index.js",
            b'0',
            BUNDLE.as_bytes(),
        ),
        (
            "repo-main/packages/dual/dist/client.js",
            b'0',
            CLIENT.as_bytes(),
        ),
    ]);
    let integrity = format!("sha512-{}", b64(&sha2::Sha512::digest(&npm_tgz)));

    let mock = MockHttp::start(move |req| {
        let path = percent_decode(&req.path);
        if path == "/@scope/dsh-plugin-dual" {
            let host = req.header("host").unwrap_or("127.0.0.1");
            HttpResponse::json(json!({
                "name": "@scope/dsh-plugin-dual",
                "dist-tags": { "latest": "2.0.0" },
                "versions": { "2.0.0": {
                    "name": "@scope/dsh-plugin-dual", "version": "2.0.0",
                    "dist": { "tarball": format!("http://{host}/tarball.tgz"),
                              "integrity": integrity }
                } }
            }))
        } else if path == "/tarball.tgz" {
            HttpResponse::text(200, npm_tgz.clone())
        } else if path == "/owner/repo/tar.gz/main" {
            HttpResponse::text(200, gh_tgz.clone())
        } else {
            HttpResponse::text(404, "not found")
        }
    });
    let base = mock.base.clone();

    let tmp = TempDir::new("plugin-download");
    let mut core = Core::spawn(tmp.path(), Ctx::DbOnly);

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
                "plugins.importNpm",
                "plugins.importGithub",
                "plugins.client",
                "plugins.profile.get",
                "plugins.profile.put",
                "plugins.loadProfile"
            ]
            .iter()
            .all(|op| ops.contains(op)),
        "health 含新 op: {}",
        r.body
    );

    // npm 真下载：metadata -> tarball -> integrity 校验 -> 解包落盘登记
    let r = core.op_body(
        "plugins.importNpm",
        json!({ "spec": "@scope/dsh-plugin-dual", "registryBase": base }),
    );
    assert!(
        r.ok()
            && r.body["downloaded"] == true
            && r.body["version"] == "2.0.0"
            && r.body["source"] == "npm:@scope/dsh-plugin-dual@2.0.0"
            && r.body["integrityVerified"] == true
            && r.body["hasClient"] == true
            && r.body["clientRel"] == "dist/client.js",
        "npm 真下载安装: {}",
        r.body
    );
    let install_dir = r.body["installDir"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    assert!(
        !install_dir.is_empty() && Path::new(&install_dir).join("dist/client.js").exists(),
        "npm 解包落盘: {install_dir}"
    );
    assert_eq!(
        r.body["tools"][0]["name"], "base-echo",
        "npm 导入沙箱注册工具: {}",
        r.body["tools"]
    );

    // 双面 client 代码取回
    let r = core.call(json!({ "op": "plugins.client", "name": "@scope/dsh-plugin-dual" }));
    assert!(
        r.ok()
            && r.body["hasClient"] == true
            && r.body["code"]
                .as_str()
                .unwrap_or_default()
                .contains("dual client ui"),
        "client 半取回: {}",
        r.body
    );

    // GitHub 真下载：archive + 子目录
    let r = core.op_body(
        "plugins.importGithub",
        json!({
        "spec": "github:owner/repo#main:packages/dual", "archiveBase": base }),
    );
    assert!(
        r.ok()
            && r.body["downloaded"] == true
            && r.body["source"] == "github:owner/repo#main:packages/dual"
            && Path::new(r.body["installDir"].as_str().unwrap_or_default())
                .join("package.json")
                .exists(),
        "GitHub archive 真下载安装: {}",
        r.body
    );

    // profile：patch config 覆盖 bundle config + settings 跨加载持久
    let r = core.op_body(
        "plugins.profile.put",
        json!({
        "profile": { "name": "default", "bundles": ["@scope/dsh-plugin-dual"],
            "patch": [{ "name": "@scope/dsh-plugin-dual", "config": { "prefix": "prof-" } }] } }),
    );
    assert!(
        r.ok() && r.body["profile"]["bundles"].as_array().unwrap().len() == 1,
        "profile 保存: {}",
        r.body
    );
    let r = core.op("plugins.loadProfile");
    assert!(
        r.ok()
            && r.body["loaded"][0]["tools"][0]["name"] == "prof-echo"
            && r.body["effectsRun"] == 1,
        "profile 加载 config 分层覆盖: {}",
        r.body
    );
    let r = core.op("plugins.loadProfile");
    assert!(
        r.ok() && r.body["loaded"][0]["tools"][0]["desc"] == "count=2",
        "settings 跨加载持久递增: {}",
        r.body["loaded"][0]["tools"]
    );

    // 坏 spec / 不存在包人话报错
    let r = core.op_body(
        "plugins.importNpm",
        json!({ "spec": "no-such-pkg", "registryBase": base }),
    );
    assert!(
        !r.ok() && (r.hint().contains("找不到") || r.hint().contains("404")),
        "npm 不存在包报错: {}",
        r.hint()
    );
}

/// 最小百分号解码（registry 路径里的 %40/%2F 等）。
fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}
