# 大改重装弹窗（installer 更新）

小更新仍静默热更新；壳/core 大改、热更新装不了时，软件内弹出更新
窗口，用户点「立即更新」即可下载并启动安装包，不用自己找链接。

## manifest 字段设计

在现有 `update/manifest.json` 上加一个可选顶层字段 `installer`
（新旧两种 manifest 格式都可带）：

```json
{
  "version": "0.4.0",
  "packageUrl": "package-0.4.0.json",
  "sha256": "<热更新包 sha256>",
  "notes": "热更新说明",
  "installer": {
    "version": "0.4.0",
    "url": "https://github.com/<用户名>/memchain/releases/download/v0.4.0/MemChain-0.4.0-setup.exe",
    "notes": "弹窗里显示的更新说明（可选，缺省用顶层 notes）",
    "sha256": "<安装包 sha256，可选，给了下载后必须校验一致才启动>"
  }
}
```

- `installer.version`：新安装包（壳）版本。当前壳版本低于它
  → `needsReinstall=true` 弹窗；等于/高于 → 不弹，照常热更新。
- `installer.url`：https 绝对地址，或相对 manifest 地址的相对
  路径（core 按候选来源 resolve 成绝对地址下发）。http、协议
  相对 `//`、其它 scheme 一律拒绝。
- 无 `installer` 字段 = 纯小更新，旧清单完全兼容，静默热更新。
- `installer` 写坏（版本不合法、url 不合法、sha256 不合法）→
  整份 manifest 拒绝更新：宁可不更新，也不能把大改当小更新
  热装过去。解析校验在 `crates/memchain-update/src/manifest.rs`，
  判定纯函数 `plan::needs_reinstall(manifest, shell_version)`。

## 判定用的壳版本

优先级：sidecar ctx `shellVersion` > 环境变量
`MEMCHAIN_SHELL_VERSION`（壳启动 sidecar 时注入、core 子进程
继承）> 回退 `codeVersion`（sidecar VERSION）。

回退口径下热更新会抬 codeVersion，所以 `needsReinstall` 时
core 的自动轮（`update.tick`）和手动热装（`update.applyRoute`
fromUrl）都**拦住热更新**，新前端不会先装上掩盖弹窗；用户装
新壳后 codeVersion 追平、判定自动消失，后续热更新照常。
壳将来注入真 `shellVersion` 后，即使热版已装也能判定。

发布顺序注意：本弹窗功能本身要先随一版小热更新发到用户端，
之后的大改 manifest 才能触发弹窗；`installer.version` 必须
大于用户当前壳版本（publish 脚本校验 `>=` 本次热更新版本）。

## 数据流

1. `update.tick`（sidecar 定时）/ `update.check`（关于页手动）
   抓 manifest → installer 信息同步进 kv `update-installer`
   （url 已 resolve 为绝对地址，含 sha256）。
2. `update.check` / `update.status` / `update.tick` 响应统一带：
   `needsReinstall: boolean`、`installer: {version,url,notes}|null`、
   `shellVersion: string`。`check` 的 `hasUpdate` 只表示可热
   更新，大改时恒 false。
3. 前端启动即查 `GET /api/update/status`、之后每分钟轮询：
   `needsReinstall` 时弹黑白弹窗（新版本、更新说明、
   「立即更新」「稍后」）。「稍后」按版本记 sessionStorage，
   本会话同版本不再弹，更高版本重新弹；设置→关于手动检查
   发现大改则强制弹。小更新不弹窗，走现有静默热更新+toast。
4. 「立即更新」→ `POST /api/update/installer {version}` →
   core op `update.installer`：只认 kv 里同步的大改信息
   （不接受前端任意 URL），下载到 `<dataDir>/update-installer/`
   （256MB 上限、sha256 给了必验、原子落盘）并启动安装程序
   （Windows spawn exe/msi，覆盖安装数据保留）。
   响应 `{version,path,bytes,launched,hint}`。
5. 后端下载失败/路由未接通 → 前端兜底 `window.open(installer.url)`
   打开下载页，弹窗保留可重试。

## 发布大改

```bash
cargo run -p memchain-update --bin publish-update -- 0.4.0 "大改说明" \
  --installer-version 0.4.0 \
  --installer-url https://github.com/<用户名>/memchain/releases/download/v0.4.0/MemChain-0.4.0-setup.exe \
  --installer-notes "弹窗更新说明" \
  --installer-sha256 <安装包 sha256>
```

之后的小更新默认沿用旧 `installer`（旧壳用户没重装完弹窗
不能消失）：publish 脚本同时查本地上一份与远端 manifest
（远端回填过 installer 而本地没有时以远端为准，取版本高者、
同版取远端），沿用前按同一口径校验 version/url/sha256，
写坏中止发布不传播。远端查不到且本地也没有 installer 时
默认中止（防覆盖远端回填），确属离线加 `--offline`；确认
不再需要时加 `--no-installer` 清掉。新版本号必须高于本地
与远端 manifest，否则中止。脚本测试：
`cargo test -p memchain-update --bin publish-update`。

## sidecar 待接（薄层转发）

core op 已实现，sidecar 只需加一条路由转发（与现有
`/api/update/*` 同口径，带 ctx 上下文）：

- `POST /api/update/installer` → core op `update.installer`，
  body 原样透传 `{version?: string, launch?: boolean}`
  （`launch:false` 只下载不启动），响应 body 原样回 HTTP。
- 可选：ctx 增加 `shellVersion`（壳版本真值），或壳启动
  sidecar 时注入环境变量 `MEMCHAIN_SHELL_VERSION`（core
  自动读取，sidecar 无需改）。
