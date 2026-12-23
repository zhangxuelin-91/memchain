//! JS bundle 沙箱：rquickjs（QuickJS）嵌入执行插件 `apply(ctx)`，
//! 替代 sidecar 的 `node:vm` 方案（`POST /api/plugins/load`）。
//!
//! 评估结论（2026-12-23 本机实测）：rquickjs 0.8.1 可拉取、
//! 可构建（QuickJS C 源码经 cc 编译，与 rusqlite bundled 同类
//! 成本）、eval/中断/内存上限 API 齐全，故用真引擎，不做受限
//! 解释器。Windows 侧同为 cc/MSVC 编 C 源码，CI 构建时验证。
//!
//! 沙箱纪律对齐 vm 版并更严：
//! - 每次加载全新 Runtime+Context，插件间/与宿主间零共享；
//! - 宿主对象一个不传进去：`module`/`exports`/`console`/`ctx`
//!   全部由上下文内 JS 前奏创建，`config` 以 JSON 文本传入、
//!   上下文内 `JSON.parse`；工具注册与日志只以 JSON 文本读回。
//!   QuickJS realm 内没有 process/require/fs/fetch 等环境权威，
//!   `constructor.constructor('return process')()` 这类逃逸拿到的
//!   也只是 realm 内的 Function，够不到宿主——vm 版靠
//!   `codeGeneration.strings=false` 堵的洞在这里不存在宿主面；
//! - 同步死循环靠 interrupt handler 按截止时间打断（vm timeout
//!   等价），async apply 靠 pending job 泵 + 同一截止时间；
//! - 内存上限 + 栈上限防插件把宿主打爆（vm 版没有，新增防线）；
//! - ctx 只给 Cordis 组合面：tools.register / log / config +
//!   settings.namespace（读写回传）/ sessions.list /
//!   llm.models（只读快照）/ effect（disposer 逆序执行）/
//!   plugin（嵌套 apply 同 ctx）。文件/网络/进程不在 ctx 里：
//!   声明了危险权限的插件在 manifest 校验阶段已被拒，沙箱内
//!   也根本没有对应能力可给。`exports.inject` 声明依赖的
//!   服务，未知服务名明确报错（拼写错误不当场暴露就会变成
//!   运行时 undefined）。

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use rquickjs::{Context, Runtime};

use crate::is_unsafe_bundle_path;

/// 插件经 `ctx.tools.register({name, desc})` 注册的一个工具
/// （name/desc 已按 JS `String()` 口径强制转换，与 sidecar 一致）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RegisteredTool {
    pub name: String,
    pub desc: String,
}

/// 加载成功结果。`logs` 为插件 `ctx.log(...)`/`console.*` 的输出
/// （sidecar vm 版直接丢弃；这里捕获回传供界面展示，已限条数
/// 与单条长度，防刷屏打爆宿主）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PluginLoadOutcome {
    pub tools: Vec<RegisteredTool>,
    pub logs: Vec<String>,
    /// settings 全量快照 JSON（`{ns:{k:v}}`，初始值 + 本次
    /// `ctx.settings.namespace(..).set(..)` 的结果），调用方
    /// 落库后下次加载经 services_json 传回。
    pub settings_json: String,
    /// apply 完成后实际执行的 effect disposer 数（逆序执行，
    /// 抛错的也计数、错误进 logs 不判失败）。
    pub effects_run: usize,
    /// 插件 `exports.inject` 声明并通过校验的服务名（去重保序）。
    pub inject: Vec<String>,
}

/// inject 可声明的服务名（ctx 实际给的组合面）。
pub const INJECTABLE_SERVICES: [&str; 6] =
    ["tools", "log", "config", "settings", "sessions", "llm"];

/// 沙箱限额。默认对齐 sidecar：apply 总时限 3 秒；
/// 内存 64MB / 栈 1MB 为新增防线（正常 DSH bundle 远用不到）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SandboxLimits {
    pub timeout: Duration,
    pub memory_limit_bytes: usize,
    pub max_stack_bytes: usize,
}

impl Default for SandboxLimits {
    fn default() -> Self {
        SandboxLimits {
            timeout: Duration::from_secs(3),
            memory_limit_bytes: 64 << 20,
            max_stack_bytes: 1 << 20,
        }
    }
}

const MAX_LOGS: usize = 100;
const MAX_LOG_CHARS: usize = 500;
const MAX_TOOLS: usize = 256;

/// 在沙箱里执行插件 bundle 代码并调用其 `apply(ctx, config)`
/// （`module.exports.apply` 或 `module.exports` 本身为函数，
/// 与 sidecar 口径一致）。`config_json` 为 JSON 文本（空串按
/// `{}`）；非法 JSON 直接报错不进沙箱。services 走空快照，
/// 完整 Cordis ctx 见 [`run_plugin_bundle_with_services`]。
///
/// 错误文案对齐 sidecar：未导出 apply 报「插件未导出
/// apply(ctx)」、超时报「插件 apply 超过 N 秒未完成」，其余
/// 为 JS 异常信息本身（调用方再包「插件加载失败：」前缀，
/// 与 sidecar 路由一致）。
pub fn run_plugin_bundle(
    code: &str,
    config_json: &str,
    limits: SandboxLimits,
) -> Result<PluginLoadOutcome, String> {
    run_plugin_bundle_with_services(code, config_json, "{}", limits)
}

/// 同 [`run_plugin_bundle`]，并注入 Cordis 服务快照
/// `services_json`：`{"settings":{ns:{k:v}},"sessions":[...],
/// "models":[...]}`（空串/缺字段按空快照）。
///
/// ctx 组合面：
/// - `tools.register({name,desc})` / `log(...)` / `config`；
/// - `settings.namespace(name)` → `{get(k,def), set(k,v), all()}`，
///   初始值来自 services.settings，set 结果回
///   [`PluginLoadOutcome::settings_json`]；
/// - `sessions.list()` / `llm.models()` 只读快照（每次深拷贝，
///   改返回值不影响快照本身）；
/// - `effect(fn)` 注册 disposer，apply 完成（或抛错）后按
///   逆序执行，抛错记 logs 不判失败，计数回 effects_run；
/// - `plugin(child)` 嵌套 apply 同一 ctx（child 为带
///   `apply(ctx)` 的对象或函数本身），返回值透传（可 await）。
///
/// `exports.inject`（或裸函数导出的 `.inject`）声明依赖服务，
/// 只认 [`INJECTABLE_SERVICES`]，未知服务/非字符串数组明确
/// 报错；嵌套 child 的 inject 同样校验。
pub fn run_plugin_bundle_with_services(
    code: &str,
    config_json: &str,
    services_json: &str,
    limits: SandboxLimits,
) -> Result<PluginLoadOutcome, String> {
    if code.trim().is_empty() {
        return Err("缺插件代码 code".to_string());
    }
    let config_text = if config_json.trim().is_empty() {
        "{}"
    } else {
        config_json
    };
    // 先在宿主侧验 JSON 合法性（只验不传对象），非法直接拒
    serde_json::from_str::<serde_json::Value>(config_text)
        .map_err(|e| format!("插件 config 不是合法 JSON：{e}"))?;
    let services_text = normalize_services(services_json)?;

    let runtime = Runtime::new().map_err(|e| e.to_string())?;
    runtime.set_memory_limit(limits.memory_limit_bytes);
    runtime.set_max_stack_size(limits.max_stack_bytes);
    let deadline = Instant::now() + limits.timeout;
    runtime.set_interrupt_handler(Some(Box::new(move || Instant::now() >= deadline)));
    let context = Context::full(&runtime).map_err(|e| e.to_string())?;

    // 前奏：全部在上下文内创建（与 sidecar vm 前奏同形），
    // config/services 以 JSON 文本嵌入、上下文内解析。
    let prelude = format!(
        "globalThis.module={{exports:{{}}}};globalThis.exports=globalThis.module.exports;\
         globalThis.__tools=[];globalThis.__logs=[];globalThis.__effects=[];\
         globalThis.__inject=[];globalThis.__effectsRun=0;\
         globalThis.__pushLog=function(){{if(__logs.length<{MAX_LOGS})\
           __logs.push(Array.prototype.map.call(arguments,String).join(' ').slice(0,{MAX_LOG_CHARS}));}};\
         globalThis.console={{log:__pushLog,warn:__pushLog,error:__pushLog}};\
         globalThis.__config=JSON.parse({config});\
         globalThis.__services=JSON.parse({services});\
         globalThis.__settings=__services.settings||{{}};\
         globalThis.__copy=function(v){{return JSON.parse(JSON.stringify(v));}};\
         globalThis.__checkInject=function(list,where){{\
           if(list===undefined||list===null)return;\
           if(!Array.isArray(list))throw new Error(where+' inject 应为服务名数组');\
           var known={known};\
           for(var i=0;i<list.length;i++){{var n=list[i];\
             if(typeof n!=='string'||known.indexOf(n)<0)\
               throw new Error(where+' inject 声明了未知服务：'+String(n)+\
                 '（可用服务：'+known.join('/')+'）');\
             if(__inject.indexOf(n)<0)__inject.push(n);}}}};\
         globalThis.__ctx={{\
           tools:{{register:function(t){{\
             if(__tools.length>={MAX_TOOLS})throw new Error('插件注册工具过多（上限 {MAX_TOOLS}）');\
             __tools.push({{name:String(t.name),desc:String(t.desc||\"\")}});}}}},\
           log:__pushLog,config:__config,\
           settings:{{namespace:function(name){{name=String(name);return{{\
             get:function(k,def){{var ns=__settings[name];\
               return (ns&&Object.prototype.hasOwnProperty.call(ns,k))?ns[k]:def;}},\
             set:function(k,v){{if(!__settings[name]||typeof __settings[name]!=='object'\
                 ||Array.isArray(__settings[name]))__settings[name]={{}};\
               __settings[name][String(k)]=v;}},\
             all:function(){{return __copy(__settings[name]||{{}});}}}};}}}},\
           sessions:{{list:function(){{return __copy(__services.sessions||[]);}}}},\
           llm:{{models:function(){{return __copy(__services.models||[]);}}}},\
           effect:function(fn){{if(typeof fn!=='function')\
               throw new Error('ctx.effect 需要 disposer 函数');\
             __effects.push(fn);}},\
           plugin:function(child){{var fn=(child&&typeof child==='object'\
               &&Object.prototype.hasOwnProperty.call(child,'apply'))?child.apply:child;\
             if(typeof fn!=='function')\
               throw new Error('ctx.plugin 需要带 apply(ctx) 的插件对象或函数');\
             __checkInject(child&&child.inject,'嵌套插件');\
             return fn(__ctx,__config);}}}};",
        config = serde_json::to_string(config_text).unwrap(),
        services = serde_json::to_string(&services_text).unwrap(),
        known = serde_json::to_string(&INJECTABLE_SERVICES).unwrap(),
    );

    let timeout_hint = format!(
        "插件 apply 超过 {} 秒未完成",
        limits.timeout.as_secs_f64().ceil() as u64
    );
    let eval = |src: &str| -> Result<String, String> {
        context.with(|ctx| {
            ctx.eval::<rquickjs::Value, _>(src)
                .map(|_| String::new())
                .map_err(|e| js_error_text(&ctx, e))
        })
    };
    eval(&prelude)?;
    eval(code).map_err(|e| map_timeout(e, &timeout_hint, deadline))?;

    // apply 也在上下文内同步启动（interrupt 能拦同步死循环），
    // 异步部分用 __done/__err 标记 + pending job 泵限时等待。
    // 注意：module.exports 本身是函数时 .apply 是 Function.prototype.apply，
    // 必须查自有属性，否则裸函数导出会被误认（sidecar vm 版同坑，此处修正）。
    // inject 在 apply 前校验：未知服务当场报错，不进 apply。
    let starter = "globalThis.__applyFn=(module.exports&&Object.prototype.hasOwnProperty.call(module.exports,'apply'))\
                     ?module.exports.apply:module.exports;\
                   globalThis.__hasApply=typeof __applyFn==='function';\
                   globalThis.__done=false;globalThis.__err='';\
                   if(__hasApply){var __a=__applyFn;\
                     Promise.resolve().then(function(){\
                       __checkInject(module.exports&&module.exports.inject,'插件');\
                       if(module.exports!==__a)__checkInject(__a.inject,'插件');\
                       return __a(__ctx,__config);})\
                       .then(function(){__done=true;},\
                             function(e){__err=String(e&&e.message||e);__done=true;});}";
    eval(starter).map_err(|e| map_timeout(e, &timeout_hint, deadline))?;
    let has_apply: bool = context.with(|ctx| {
        ctx.eval::<bool, _>("__hasApply")
            .map_err(|e| js_error_text(&ctx, e))
    })?;
    if !has_apply {
        return Err("插件未导出 apply(ctx)".to_string());
    }
    let apply_result = pump_until_done(
        &context,
        &runtime,
        "__done",
        "__err",
        deadline,
        &timeout_hint,
    );

    // effect disposer：apply 完成或抛错后都逆序清理（超时未
    // 完成则不跑，runtime 直接丢弃）；disposer 抛错记 logs，
    // 不覆盖 apply 的成败。
    if apply_result.is_ok() || !matches!(&apply_result, Err(e) if e == &timeout_hint) {
        let effects_starter = "globalThis.__effectsDone=false;\
            (async function(){while(__effects.length){var fn=__effects.pop();\
              __effectsRun++;\
              try{await fn();}catch(e){__pushLog('effect disposer 出错：'+String(e&&e.message||e));}}\
              __effectsDone=true;})();";
        if eval(effects_starter).is_ok() {
            let _ = pump_until_done(
                &context,
                &runtime,
                "__effectsDone",
                "__err",
                deadline,
                &timeout_hint,
            );
        }
    }
    apply_result?;

    let out_json: String = context.with(|ctx| {
        ctx.eval::<String, _>(
            "JSON.stringify({tools:__tools,logs:__logs,inject:__inject,\
             effectsRun:__effectsRun,\
             settings:(function(){try{return JSON.stringify(__settings);}\
               catch(e){return null;}})()})",
        )
        .map_err(|e| js_error_text(&ctx, e))
    })?;
    let v: serde_json::Value = serde_json::from_str(&out_json).map_err(|e| e.to_string())?;
    let tools = v
        .get("tools")
        .and_then(|t| t.as_array())
        .map(|arr| {
            arr.iter()
                .map(|t| RegisteredTool {
                    name: t
                        .get("name")
                        .and_then(|n| n.as_str())
                        .unwrap_or("")
                        .to_string(),
                    desc: t
                        .get("desc")
                        .and_then(|d| d.as_str())
                        .unwrap_or("")
                        .to_string(),
                })
                .collect()
        })
        .unwrap_or_default();
    let logs = v
        .get("logs")
        .and_then(|l| l.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|l| l.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();
    let inject = v
        .get("inject")
        .and_then(|l| l.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|l| l.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();
    let effects_run = v.get("effectsRun").and_then(|n| n.as_u64()).unwrap_or(0) as usize;
    let settings_json = v
        .get("settings")
        .and_then(|s| s.as_str())
        .map(|s| s.to_string())
        .ok_or_else(|| {
            "插件 settings 含不可序列化为 JSON 的值（函数/循环引用），无法回传".to_string()
        })?;
    Ok(PluginLoadOutcome {
        tools,
        logs,
        settings_json,
        effects_run,
        inject,
    })
}

/// 校验并规范化 services_json 为
/// `{"settings":{ns:{...}},"sessions":[...],"models":[...]}`
/// 文本；形状不对明确报错，不进沙箱。
fn normalize_services(services_json: &str) -> Result<String, String> {
    let text = if services_json.trim().is_empty() {
        "{}"
    } else {
        services_json
    };
    let v: serde_json::Value =
        serde_json::from_str(text).map_err(|e| format!("插件 services 不是合法 JSON：{e}"))?;
    let obj = v
        .as_object()
        .ok_or_else(|| "插件 services 应为 JSON 对象（settings/sessions/models）".to_string())?;
    let settings = match obj.get("settings") {
        None | Some(serde_json::Value::Null) => serde_json::json!({}),
        Some(s @ serde_json::Value::Object(map)) => {
            for (ns, val) in map {
                if !val.is_object() {
                    return Err(format!(
                        "插件 services.settings.{ns} 应为对象（namespace 的键值表）"
                    ));
                }
            }
            s.clone()
        }
        Some(_) => return Err("插件 services.settings 应为对象（{ns:{k:v}}）".to_string()),
    };
    let sessions = match obj.get("sessions") {
        None | Some(serde_json::Value::Null) => serde_json::json!([]),
        Some(s @ serde_json::Value::Array(_)) => s.clone(),
        Some(_) => return Err("插件 services.sessions 应为数组".to_string()),
    };
    let models = match obj.get("models") {
        None | Some(serde_json::Value::Null) => serde_json::json!([]),
        Some(m @ serde_json::Value::Array(_)) => m.clone(),
        Some(_) => return Err("插件 services.models 应为数组".to_string()),
    };
    Ok(serde_json::json!({
        "settings": settings,
        "sessions": sessions,
        "models": models,
    })
    .to_string())
}

/// 泵 pending job 直到 JS 侧 done 标记置位；err 标记非空按
/// JS 异常返回。无 job 可跑却未完成 = 在等永不 resolve 的
/// Promise（沙箱内无定时器/IO），直接按超时报，不空转。
fn pump_until_done(
    context: &Context,
    runtime: &Runtime,
    done_flag: &str,
    err_flag: &str,
    deadline: Instant,
    timeout_hint: &str,
) -> Result<(), String> {
    loop {
        let (done, err): (bool, String) = context.with(|ctx| {
            let done = ctx
                .eval::<bool, _>(done_flag)
                .map_err(|e| js_error_text(&ctx, e))?;
            let err = ctx
                .eval::<String, _>(err_flag)
                .map_err(|e| js_error_text(&ctx, e))?;
            Ok::<_, String>((done, err))
        })?;
        if done {
            if !err.is_empty() {
                return Err(err);
            }
            return Ok(());
        }
        if Instant::now() >= deadline {
            return Err(timeout_hint.to_string());
        }
        match runtime.execute_pending_job() {
            Ok(true) => continue,
            Ok(false) => return Err(timeout_hint.to_string()),
            Err(job_err) => {
                // job 内同步抛错已由 err 标记捕获；这里是引擎层
                // 异常（如 interrupt 打断死循环）
                let text = format!("{job_err:?}");
                return Err(map_timeout(text, timeout_hint, deadline));
            }
        }
    }
}

/// interrupt 打断时 QuickJS 抛的是泛化异常；已过截止时间的
/// 一律归类为超时文案（与 sidecar vm timeout 的对外口径一致）。
fn map_timeout(err: String, timeout_hint: &str, deadline: Instant) -> String {
    if Instant::now() >= deadline {
        timeout_hint.to_string()
    } else {
        err
    }
}

/// 把 rquickjs 错误转成 JS 异常的人话文本（Error.message 优先）。
fn js_error_text(ctx: &rquickjs::Ctx, err: rquickjs::Error) -> String {
    let caught = rquickjs::CaughtError::from_error(ctx, err);
    match caught {
        rquickjs::CaughtError::Exception(ex) => ex.message().unwrap_or_else(|| format!("{ex:?}")),
        other => format!("{other}"),
    }
}

/// 读取插件目录内的 bundle 文件：入口先过路径安全校验，
/// 再 canonicalize 双查（符号链接逃逸也拒），只读文件不执行。
pub fn read_bundle(plugin_dir: &Path, bundle_rel: &str) -> Result<String, String> {
    if is_unsafe_bundle_path(bundle_rel) {
        return Err(format!(
            "dsh.bundle 入口不安全：{bundle_rel}（只能是插件目录内的相对路径）"
        ));
    }
    let base = plugin_dir
        .canonicalize()
        .map_err(|e| format!("插件目录不存在：{}（{e}）", plugin_dir.display()))?;
    let full: PathBuf = base.join(bundle_rel);
    let real = full
        .canonicalize()
        .map_err(|e| format!("插件 bundle 不存在：{bundle_rel}（{e}）"))?;
    if !real.starts_with(&base) {
        return Err(format!(
            "dsh.bundle 入口不安全：{bundle_rel}（只能是插件目录内的相对路径）"
        ));
    }
    std::fs::read_to_string(&real).map_err(|e| format!("插件 bundle 读取失败：{e}"))
}

/// 读 bundle 并在沙箱执行（安装后加载的完整一步）。
pub fn load_plugin_from_dir(
    plugin_dir: &Path,
    bundle_rel: &str,
    config_json: &str,
    limits: SandboxLimits,
) -> Result<PluginLoadOutcome, String> {
    let code = read_bundle(plugin_dir, bundle_rel)?;
    run_plugin_bundle(&code, config_json, limits)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(code: &str) -> Result<PluginLoadOutcome, String> {
        run_plugin_bundle(code, "{}", SandboxLimits::default())
    }

    #[test]
    fn registers_tools_via_apply_and_bare_export() {
        let out = run("module.exports.apply = (ctx) => { \
               ctx.tools.register({name: 'echo', desc: '回声'}); \
               ctx.tools.register({name: 42}); \
               ctx.log('hello', 'plugin'); };")
        .unwrap();
        assert_eq!(
            out.tools,
            vec![
                RegisteredTool {
                    name: "echo".into(),
                    desc: "回声".into()
                },
                RegisteredTool {
                    name: "42".into(),
                    desc: "".into()
                },
            ]
        );
        assert_eq!(out.logs, vec!["hello plugin"]);
        // module.exports 本身是函数也认（sidecar 同口径）
        let out = run("module.exports = (ctx) => ctx.tools.register({name: 'bare'});").unwrap();
        assert_eq!(out.tools[0].name, "bare");
        // exports 别名可用
        let out = run("exports.apply = (ctx) => ctx.tools.register({name: 'alias'});").unwrap();
        assert_eq!(out.tools[0].name, "alias");
    }

    #[test]
    fn config_passed_as_parsed_json() {
        let out = run_plugin_bundle(
            "module.exports.apply = (ctx, config) => { \
               ctx.tools.register({name: config.prefix + ctx.config.suffix}); };",
            r#"{"prefix":"pre-","suffix":"suf"}"#,
            SandboxLimits::default(),
        )
        .unwrap();
        assert_eq!(out.tools[0].name, "pre-suf");
        // 非法 config JSON 不进沙箱直接拒
        let err = run_plugin_bundle(
            "module.exports.apply=()=>{};",
            "{oops",
            SandboxLimits::default(),
        )
        .unwrap_err();
        assert!(err.contains("config 不是合法 JSON"), "{err}");
        // 空 config 按 {}
        assert!(
            run_plugin_bundle(
                "module.exports.apply=(ctx)=>ctx.tools.register({name:String(typeof ctx.config)});",
                "",
                SandboxLimits::default()
            )
            .unwrap()
            .tools[0]
                .name
                == "object"
        );
    }

    #[test]
    fn async_apply_awaited() {
        let out = run("module.exports.apply = async (ctx) => { \
               await Promise.resolve(); \
               await Promise.resolve(); \
               ctx.tools.register({name: 'async-tool'}); };")
        .unwrap();
        assert_eq!(out.tools[0].name, "async-tool");
        // async 里抛错透传
        let err = run("module.exports.apply = async () => { throw new Error('boom-async'); };")
            .unwrap_err();
        assert!(err.contains("boom-async"), "{err}");
    }

    #[test]
    fn missing_apply_and_throw_and_syntax_error() {
        assert_eq!(
            run("module.exports = {};").unwrap_err(),
            "插件未导出 apply(ctx)"
        );
        assert_eq!(run("").unwrap_err(), "缺插件代码 code");
        let err = run("module.exports.apply = () => { throw new Error('boom'); };").unwrap_err();
        assert!(err.contains("boom"), "{err}");
        let err = run("const = ;").unwrap_err();
        assert!(!err.is_empty());
        // register 传 null：JS 读 .name 抛错（sidecar 同行为）
        let err = run("module.exports.apply = (ctx) => ctx.tools.register(null);").unwrap_err();
        assert!(!err.is_empty());
    }

    #[test]
    fn escape_attempts_have_no_host_authority() {
        // 环境权威一律不存在
        let out = run("module.exports.apply = (ctx) => { \
               const probe = [typeof process, typeof require, typeof fetch, \
                              typeof setTimeout, typeof Buffer, typeof global].join(','); \
               ctx.tools.register({name: probe}); };")
        .unwrap();
        assert_eq!(
            out.tools[0].name,
            "undefined,undefined,undefined,undefined,undefined,undefined"
        );
        // vm 版实测可逃的 constructor 链：这里拿到的是 realm 内
        // Function，return process 仍是 ReferenceError
        let err = run("module.exports.apply = (ctx) => { \
               const p = ctx.tools.register.constructor('return process')(); \
               ctx.tools.register({name: String(p)}); };")
        .unwrap_err();
        assert!(err.contains("process"), "{err}");
        let err = run(
            "module.exports.apply = () => { \
               this.constructor.constructor('return this.process.mainModule.require(\"fs\")')(); };",
        )
        .unwrap_err();
        assert!(!err.is_empty());
        // eval 在 realm 内可用但够不到宿主
        let out =
            run("module.exports.apply = (ctx) => ctx.tools.register({name: String(eval('1+2'))});")
                .unwrap();
        assert_eq!(out.tools[0].name, "3");
    }

    #[test]
    fn infinite_loop_interrupted_by_deadline() {
        let limits = SandboxLimits {
            timeout: Duration::from_millis(300),
            ..SandboxLimits::default()
        };
        let started = Instant::now();
        let err = run_plugin_bundle(
            "module.exports.apply = () => { while (true) {} };",
            "{}",
            limits,
        )
        .unwrap_err();
        assert!(err.contains("未完成"), "{err}");
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "死循环必须被打断"
        );
        // 顶层死循环同样打断
        let err = run_plugin_bundle("while (true) {}", "{}", limits).unwrap_err();
        assert!(err.contains("未完成"), "{err}");
        // 永不 resolve 的 Promise 按超时报、不空转
        let started = Instant::now();
        let err = run_plugin_bundle(
            "module.exports.apply = () => new Promise(() => {});",
            "{}",
            limits,
        )
        .unwrap_err();
        assert!(err.contains("未完成"), "{err}");
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn memory_limit_stops_allocation_bomb() {
        let limits = SandboxLimits {
            timeout: Duration::from_secs(10),
            memory_limit_bytes: 8 << 20,
            ..SandboxLimits::default()
        };
        let err = run_plugin_bundle(
            "module.exports.apply = () => { const a = []; \
               while (true) a.push(new Array(100000).fill('xxxxxxxxxx')); };",
            "{}",
            limits,
        )
        .unwrap_err();
        assert!(!err.is_empty());
    }

    #[test]
    fn fresh_runtime_no_cross_plugin_pollution() {
        run("globalThis.polluted = 'yes'; module.exports.apply = () => {};").unwrap();
        let out = run(
            "module.exports.apply = (ctx) => ctx.tools.register({name: String(globalThis.polluted)});",
        )
        .unwrap();
        assert_eq!(out.tools[0].name, "undefined");
    }

    #[test]
    fn log_and_tool_caps() {
        let out = run("module.exports.apply = (ctx) => { \
               for (let i = 0; i < 500; i++) ctx.log('x'.repeat(2000)); };")
        .unwrap();
        assert_eq!(out.logs.len(), MAX_LOGS);
        assert!(out.logs[0].chars().count() <= MAX_LOG_CHARS);
        let err = run("module.exports.apply = (ctx) => { \
               for (let i = 0; i < 1000; i++) ctx.tools.register({name: 't' + i}); };")
        .unwrap_err();
        assert!(err.contains("注册工具过多"), "{err}");
    }

    #[test]
    fn read_bundle_path_safety() {
        let dir = std::env::temp_dir().join(format!(
            "memchain-plugin-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(dir.join("dist")).unwrap();
        std::fs::write(
            dir.join("dist/index.js"),
            "module.exports.apply=(ctx)=>ctx.tools.register({name:'from-file'});",
        )
        .unwrap();
        let out =
            load_plugin_from_dir(&dir, "dist/index.js", "{}", SandboxLimits::default()).unwrap();
        assert_eq!(out.tools[0].name, "from-file");
        // 穿越/绝对路径拒；不存在拒
        assert!(read_bundle(&dir, "../outside.js").is_err());
        assert!(read_bundle(&dir, "/etc/passwd").is_err());
        assert!(read_bundle(&dir, "dist/missing.js").is_err());
        #[cfg(unix)]
        {
            // 符号链接逃逸也拒（canonicalize 双查）
            let outside = dir.parent().unwrap().join("memchain-plugin-outside.js");
            std::fs::write(&outside, "module.exports.apply=()=>{};").unwrap();
            std::os::unix::fs::symlink(&outside, dir.join("dist/link.js")).unwrap();
            assert!(read_bundle(&dir, "dist/link.js").is_err());
            let _ = std::fs::remove_file(&outside);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn run_services(code: &str, services: &str) -> Result<PluginLoadOutcome, String> {
        run_plugin_bundle_with_services(code, "{}", services, SandboxLimits::default())
    }

    #[test]
    fn ctx_settings_sessions_llm_snapshot() {
        let out = run_services(
            "module.exports.apply = (ctx) => { \
               const ns = ctx.settings.namespace('demo'); \
               const prefix = ns.get('prefix', 'def-'); \
               const missing = ns.get('nope', 'fallback'); \
               ns.set('count', 41); \
               ns.set('prefix', 'new-'); \
               const all = ns.all(); \
               const sessions = ctx.sessions.list(); \
               sessions.push({id: 'hacked'}); \
               const models = ctx.llm.models(); \
               ctx.tools.register({name: [prefix, missing, all.count, \
                 ctx.sessions.list().length, sessions[0].id, models[0].id].join('|')}); };",
            r#"{"settings":{"demo":{"prefix":"hi-"}},"sessions":[{"id":"s1"}],"models":[{"id":"m1"}]}"#,
        )
        .unwrap();
        // get 初始值/默认值、all 含 set、sessions 快照改返回值不污染
        assert_eq!(out.tools[0].name, "hi-|fallback|41|1|s1|m1");
        // set 结果回 settings_json（初始 ns 合并后全量）
        let settings: serde_json::Value = serde_json::from_str(&out.settings_json).unwrap();
        assert_eq!(settings["demo"]["prefix"], "new-");
        assert_eq!(settings["demo"]["count"], 41);
        // 新 namespace set 才落、只 get 不建空 ns
        let out = run_services(
            "module.exports.apply = (ctx) => { \
               ctx.settings.namespace('fresh').set('k', 'v'); \
               ctx.settings.namespace('readonly').get('k', 1); };",
            "{}",
        )
        .unwrap();
        let settings: serde_json::Value = serde_json::from_str(&out.settings_json).unwrap();
        assert_eq!(settings["fresh"]["k"], "v");
        assert!(settings.get("readonly").is_none());
        // services 形状不对不进沙箱
        for bad in [
            "{oops",
            "[]",
            r#"{"settings":[]}"#,
            r#"{"settings":{"a":1}}"#,
            r#"{"sessions":{}}"#,
            r#"{"models":"x"}"#,
        ] {
            assert!(
                run_services("module.exports.apply=()=>{};", bad).is_err(),
                "bad={bad}"
            );
        }
        // 旧 API 兼容：空快照默认值
        let out = run("module.exports.apply=(ctx)=>ctx.tools.register({name:'x'});").unwrap();
        assert_eq!(out.settings_json, "{}");
        assert_eq!(out.effects_run, 0);
        assert!(out.inject.is_empty());
    }

    #[test]
    fn ctx_inject_validation() {
        let out = run(
            "module.exports = { inject: ['settings', 'llm', 'settings'], \
               apply: (ctx) => ctx.tools.register({name: 'ok'}) };",
        )
        .unwrap();
        assert_eq!(out.inject, vec!["settings", "llm"]);
        // 裸函数导出的 inject 也认
        let out = run(
            "module.exports = (ctx) => ctx.tools.register({name: 'bare'}); \
             module.exports.inject = ['tools', 'log', 'config', 'sessions'];",
        )
        .unwrap();
        assert_eq!(out.inject.len(), 4);
        // 未知服务明确报错（不进 apply）
        let err = run("module.exports = { inject: ['fs'], \
               apply: (ctx) => ctx.tools.register({name: 'never'}) };")
        .unwrap_err();
        assert!(err.contains("未知服务") && err.contains("fs"), "{err}");
        // 非数组 / 非字符串元素报错
        assert!(run("module.exports={inject:'settings',apply:()=>{}};").is_err());
        assert!(run("module.exports={inject:[42],apply:()=>{}};").is_err());
    }

    #[test]
    fn ctx_effect_disposers_reverse_and_errors_logged() {
        let out = run("module.exports.apply = (ctx) => { \
               ctx.effect(() => ctx.log('first-registered')); \
               ctx.effect(() => { throw new Error('disposer-boom'); }); \
               ctx.effect(async () => { await Promise.resolve(); ctx.log('last-registered'); }); \
               ctx.log('apply-body'); };")
        .unwrap();
        // 逆序执行、async disposer 等完、抛错记 logs 不失败
        assert_eq!(out.effects_run, 3);
        assert_eq!(out.logs[0], "apply-body");
        assert_eq!(out.logs[1], "last-registered");
        assert!(out.logs[2].contains("disposer-boom"), "{:?}", out.logs);
        assert_eq!(out.logs[3], "first-registered");
        // apply 抛错也清理 effect，原错误透传
        let err = run("module.exports.apply = (ctx) => { \
               ctx.effect(() => ctx.log('cleanup')); \
               throw new Error('apply-boom'); };")
        .unwrap_err();
        assert!(err.contains("apply-boom"), "{err}");
        // effect 传非函数报错
        assert!(run("module.exports.apply=(ctx)=>ctx.effect('nope');").is_err());
    }

    #[test]
    fn ctx_plugin_nested_apply_same_ctx() {
        let out = run_services(
            "module.exports.apply = async (ctx) => { \
               await ctx.plugin({ inject: ['settings'], apply: (c) => { \
                 c.tools.register({name: 'child-obj'}); \
                 c.settings.namespace('demo').set('from', 'child'); \
                 c.effect(() => c.log('child-effect')); } }); \
               ctx.plugin((c) => c.tools.register({name: 'child-fn'})); };",
            r#"{"settings":{"demo":{}}}"#,
        )
        .unwrap();
        let names: Vec<&str> = out.tools.iter().map(|t| t.name.as_str()).collect();
        assert_eq!(names, vec!["child-obj", "child-fn"]);
        // 同 ctx：子插件 set 的 settings、注册的 effect 都回主 outcome
        let settings: serde_json::Value = serde_json::from_str(&out.settings_json).unwrap();
        assert_eq!(settings["demo"]["from"], "child");
        assert_eq!(out.effects_run, 1);
        assert_eq!(out.logs, vec!["child-effect"]);
        assert_eq!(out.inject, vec!["settings"]);
        // 嵌套未知 inject / 非插件形态报错
        let err = run("module.exports.apply=(ctx)=>ctx.plugin({inject:['network'],apply:()=>{}});")
            .unwrap_err();
        assert!(err.contains("未知服务"), "{err}");
        assert!(run("module.exports.apply=(ctx)=>ctx.plugin({});").is_err());
        assert!(run("module.exports.apply=(ctx)=>ctx.plugin(null);").is_err());
    }
}
