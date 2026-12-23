# 大改攒批清单（core/shell，下次重装一次做完）

> 2026-12-23 排查结论：以下问题动 Rust core 或 Tauri 壳，不能热更新，
> 攒到下一次大改安装包一并做，弹窗一键更新。热更新能修的已在
> 0.3.48 先修（超时对齐、凭据防覆盖边角、回滚入口、语音/表单竞态等）。

## 凭据（P0）
- 凭据文件非原子写 + 解析失败回空表：写一半崩溃后，下次保存任意
  密钥会静默抹掉其余全部提供商密钥与发信配置。改 tmp+rename 原子写、
  解析失败拒绝保存并报错、保留 .bak；Windows 0600 不生效需 ACL 或明说。
- 提供商保存先落库后存密钥：存密钥失败时 DB 尾号与旧凭据对不上；
  keyStored=false 且传了新密钥应报错。改先存密钥或失败回滚 DB 行。
- 环境变量优先于 UI 保存值：保存报成功却不生效，hint 需明说被 env 覆盖。
- core ctx 只认顶层字段（body 里的 credPath/appRoot/shellVersion 不得生效；
  0.3.48 已在 sidecar 剥除，core 端再堵一道）。
- MCP env 按名合并保留未改值（0.3.48 已拦截打码串落库）。
- Provider 清空 baseUrl 回目录默认：upsert 区分未传/空保留与显式 null 清空。
- models/custom 缺省保留旧值，不全量清空。
- 发信保存缺省保留 prev host/port/ssl/from，不重置为 QQ 默认。

## 更新/回滚
- confirmPending 版本不符时真回滚（现只清 pending，文件/kv 永久错位）。
- 落地与 kv 事务化：journal 保留到 kv 落完，kv 写失败报错。
- 手动回滚走 journal，中途崩溃可恢复；回滚后可 redo 或明确文案。
- installer 强制 sha256（或签名校验），不接受无校验 exe。
- 同版重装不得覆盖备份/prev，削弱回滚。
- core op 自带截止/可取消，sidecar 超时先取消再杀（现 kill 丢验证码/
  token/团队房间内存态）。
- 壳 Cargo.toml 版本（现 0.3.35）与 tauri.conf 同步机制，
  保证大改判定 MEMCHAIN_SHELL_VERSION 真值。

## 功能语义
- 真实逐工具审批与权限执行（前端正则只能防误触）。
- 账号会话真校验/注销（auth.me/logout），前端 localStorage 标记不够。
- 多会话并行生成与服务端取消、生成任务恢复。
- 麦克风/语音识别/窗口控制的 shell 能力探测与原生兜底，
  invoke 失败给人话提示不静默。
