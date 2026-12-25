//! 对话 MCP/Skill 作用域的强制执行纯逻辑（后端真值口径）。
//!
//! 前端开关（useAppStore scopeCap/effectiveScope）只是界面层
//! 收窄：chat 请求里的 scope 名单是客户端自报，子对话完全
//! 可以绕过界面直接报一份扩大的名单。后端强制执行分三层：
//! - 本模块：名单归一、父子只缩不扩的交集计算、越界名单
//!   剔除并报告（dropped），纯函数可测；
//! - core 路由层：作用域设置落 kv `chat-scopes`（scope.set
//!   op 同步），chat 时按 sessionId 父链找最近的已记录祖先
//!   名单作上限，请求名单与上限取交集后才注入/暴露工具；
//! - MCP 工具注册表（[`crate::mcp::McpToolRegistry`]）：只
//!   spawn 作用域内的服务器、只暴露其工具，模型报出作用域
//!   外的工具名一律拒绝执行、不 spawn、不调用。
//!
//! 口径与前端一致：祖先都没显式设过作用域 = 不设限；最近
//! 的已设祖先名单即上限（设成空 = 子对话一个都不能开）。

use std::collections::BTreeMap;

/// 一个对话显式设置的作用域名单（mcp 服务器名 / skill 名）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ChatScope {
    pub mcp: Vec<String>,
    pub skills: Vec<String>,
}

impl ChatScope {
    /// 归一：去首尾空白、去空、去重保序（与 chat 请求解析
    /// 同口径，落 kv 与比较前都先过这里）。
    pub fn normalized(mcp: &[String], skills: &[String]) -> ChatScope {
        ChatScope {
            mcp: normalize_names(mcp),
            skills: normalize_names(skills),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.mcp.is_empty() && self.skills.is_empty()
    }

    pub fn allows_mcp(&self, name: &str) -> bool {
        self.mcp.iter().any(|x| x == name)
    }

    pub fn allows_skill(&self, name: &str) -> bool {
        self.skills.iter().any(|x| x == name)
    }
}

fn normalize_names(names: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for name in names {
        let name = name.trim();
        if !name.is_empty() && !out.iter().any(|x| x == name) {
            out.push(name.to_string());
        }
    }
    out
}

/// 只缩不扩的生效名单：请求名单 ∩ 祖先上限。`cap=None`
/// （祖先都没设过）不设限、原样生效；`cap=Some(空)` 时
/// 全部剔除。被剔除的越界项按 mcp/skills 分开回，调用方
/// 在注入里明说，不静默吞掉让用户以为开关生效了。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EffectiveScope {
    pub scope: ChatScope,
    pub dropped_mcp: Vec<String>,
    pub dropped_skills: Vec<String>,
}

impl EffectiveScope {
    pub fn dropped_any(&self) -> bool {
        !self.dropped_mcp.is_empty() || !self.dropped_skills.is_empty()
    }
}

pub fn effective_scope(requested: &ChatScope, cap: Option<&ChatScope>) -> EffectiveScope {
    let requested = ChatScope::normalized(&requested.mcp, &requested.skills);
    let Some(cap) = cap else {
        return EffectiveScope {
            scope: requested,
            dropped_mcp: Vec::new(),
            dropped_skills: Vec::new(),
        };
    };
    let cap = ChatScope::normalized(&cap.mcp, &cap.skills);
    let split = |names: &[String], allowed: &[String]| {
        let mut kept = Vec::new();
        let mut dropped = Vec::new();
        for name in names {
            if allowed.iter().any(|x| x == name) {
                kept.push(name.clone());
            } else {
                dropped.push(name.clone());
            }
        }
        (kept, dropped)
    };
    let (mcp, dropped_mcp) = split(&requested.mcp, &cap.mcp);
    let (skills, dropped_skills) = split(&requested.skills, &cap.skills);
    EffectiveScope {
        scope: ChatScope { mcp, skills },
        dropped_mcp,
        dropped_skills,
    }
}

/// 子作用域设置是否越界：requested 必须 ⊆ cap（只缩不扩）。
/// scope.set 落库前用它校验带父链上限的设置；越界项回给
/// 调用方明说。cap=None 不设限、永不越界。
pub fn scope_expansion(requested: &ChatScope, cap: Option<&ChatScope>) -> Vec<String> {
    let eff = effective_scope(requested, cap);
    let mut out: Vec<String> = eff
        .dropped_mcp
        .iter()
        .map(|n| format!("MCP「{n}」"))
        .collect();
    out.extend(eff.dropped_skills.iter().map(|n| format!("Skill「{n}」")));
    out
}

/// 沿父链找作用域上限：从父对话开始向上，第一个在已记录
/// 名单表里有显式设置的祖先即上限（与前端 scopeCap 同
/// 口径）。父链成环/断链截断；自己不在链里（自己的设置
/// 不是自己的上限）。`parents` 为 sessionId -> parentId。
pub fn scope_cap<'a>(
    parents: &BTreeMap<String, Option<String>>,
    recorded: &'a BTreeMap<String, ChatScope>,
    session_id: &str,
) -> Option<&'a ChatScope> {
    let mut cur = parents.get(session_id).cloned().flatten();
    let mut seen: Vec<String> = vec![session_id.to_string()];
    while let Some(id) = cur {
        if seen.contains(&id) {
            break;
        }
        seen.push(id.clone());
        if let Some(scope) = recorded.get(&id) {
            return Some(scope);
        }
        cur = parents.get(&id).cloned().flatten();
    }
    None
}

/// 父级缩小后收窄已记录的子孙名单（scope.set 时连带）：
/// 返回被改动的 sessionId 列表。只动已显式设置过的子孙，
/// 没设过的不凭空造条目（造了会把「不设限」变「上限为空」
/// 误伤其子对话）。成环截断。
pub fn narrow_descendants(
    parents: &BTreeMap<String, Option<String>>,
    recorded: &mut BTreeMap<String, ChatScope>,
    root_id: &str,
    root_scope: &ChatScope,
) -> Vec<String> {
    let mut changed = Vec::new();
    let mut queue: Vec<String> = vec![root_id.to_string()];
    let mut seen: Vec<String> = Vec::new();
    while let Some(id) = queue.pop() {
        if seen.contains(&id) {
            continue;
        }
        seen.push(id.clone());
        for (child, parent) in parents {
            if parent.as_deref() == Some(id.as_str()) {
                queue.push(child.clone());
            }
        }
        if id == root_id {
            continue;
        }
        if let Some(child_scope) = recorded.get(&id).cloned() {
            // 子孙上限是「最近已设祖先」而非 root 本身：中间
            // 祖先设过更窄名单时以它为准，但 root 收窄后中间
            // 名单本身也会在本轮被收窄（BFS 顺序不保证父先
            // 于子处理到最终值），故直接与 root 取交集是安全
            // 的下界：只会更窄、不会扩权；中间名单的更窄
            // 部分由其自身条目保留，chat 时 cap 仍取最近祖先。
            let eff = effective_scope(&child_scope, Some(root_scope));
            if eff.dropped_any() {
                recorded.insert(id.clone(), eff.scope);
                changed.push(id);
            }
        }
    }
    changed
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scope(mcp: &[&str], skills: &[&str]) -> ChatScope {
        ChatScope::normalized(
            &mcp.iter().map(|s| s.to_string()).collect::<Vec<_>>(),
            &skills.iter().map(|s| s.to_string()).collect::<Vec<_>>(),
        )
    }

    fn parent_map(pairs: &[(&str, Option<&str>)]) -> BTreeMap<String, Option<String>> {
        pairs
            .iter()
            .map(|(id, p)| (id.to_string(), p.map(|x| x.to_string())))
            .collect()
    }

    #[test]
    fn normalize_trims_dedupes_and_drops_empty() {
        let s = ChatScope::normalized(
            &[" alpha ".into(), "".into(), "alpha".into(), "beta".into()],
            &["  ".into()],
        );
        assert_eq!(s.mcp, vec!["alpha", "beta"]);
        assert!(s.skills.is_empty());
        assert!(s.allows_mcp("alpha") && !s.allows_mcp("ghost"));
    }

    #[test]
    fn effective_scope_only_narrows() {
        // 无上限：原样生效
        let req = scope(&["a", "b"], &["s1"]);
        let eff = effective_scope(&req, None);
        assert_eq!(eff.scope, req);
        assert!(!eff.dropped_any());
        // 有上限：越界剔除并报告，界内保留
        let cap = scope(&["a"], &["s1", "s2"]);
        let eff = effective_scope(&req, Some(&cap));
        assert_eq!(eff.scope, scope(&["a"], &["s1"]));
        assert_eq!(eff.dropped_mcp, vec!["b"]);
        assert!(eff.dropped_skills.is_empty());
        // 上限为空：一个都不能开
        let eff = effective_scope(&req, Some(&ChatScope::default()));
        assert!(eff.scope.is_empty());
        assert_eq!(eff.dropped_mcp, vec!["a", "b"]);
        assert_eq!(eff.dropped_skills, vec!["s1"]);
        // 子名单比上限窄：合法，不误报
        let eff = effective_scope(&scope(&[], &["s2"]), Some(&cap));
        assert_eq!(eff.scope, scope(&[], &["s2"]));
        assert!(!eff.dropped_any());
    }

    #[test]
    fn expansion_names_out_of_cap_items() {
        let cap = scope(&["a"], &[]);
        let extra = scope_expansion(&scope(&["a", "b"], &["s1"]), Some(&cap));
        assert_eq!(extra, vec!["MCP「b」", "Skill「s1」"]);
        assert!(scope_expansion(&scope(&["x"], &[]), None).is_empty());
    }

    #[test]
    fn cap_is_nearest_recorded_ancestor() {
        // p(根,设了) -> c(没设) -> g：g 的上限是 p
        // p -> c(设了更窄) -> g：g 的上限是 c（最近者）
        let parents = parent_map(&[
            ("p", None),
            ("c", Some("p")),
            ("g", Some("c")),
            ("other", None),
        ]);
        let mut recorded = BTreeMap::new();
        recorded.insert("p".to_string(), scope(&["a", "b"], &["s1"]));
        assert_eq!(
            scope_cap(&parents, &recorded, "g"),
            Some(&scope(&["a", "b"], &["s1"]))
        );
        recorded.insert("c".to_string(), scope(&["a"], &[]));
        assert_eq!(
            scope_cap(&parents, &recorded, "g"),
            Some(&scope(&["a"], &[]))
        );
        // 自己的设置不是自己的上限；根对话无上限
        assert_eq!(
            scope_cap(&parents, &recorded, "c"),
            Some(&scope(&["a", "b"], &["s1"]))
        );
        assert_eq!(scope_cap(&parents, &recorded, "p"), None);
        assert_eq!(scope_cap(&parents, &recorded, "other"), None);
        // 未知会话/断链：无上限（不凭空造限制，也不报错）
        assert_eq!(scope_cap(&parents, &recorded, "ghost"), None);
        // 成环截断不死循环
        let cyclic = parent_map(&[("x", Some("y")), ("y", Some("x"))]);
        assert_eq!(scope_cap(&cyclic, &recorded, "x"), None);
    }

    #[test]
    fn parent_shrink_narrows_recorded_descendants() {
        let parents = parent_map(&[
            ("p", None),
            ("c", Some("p")),
            ("g", Some("c")),
            ("sibling", Some("p")),
            ("other", None),
        ]);
        let mut recorded = BTreeMap::new();
        recorded.insert("p".to_string(), scope(&["a"], &[]));
        recorded.insert("c".to_string(), scope(&["a", "b"], &["s1"]));
        recorded.insert("g".to_string(), scope(&["b"], &[]));
        // sibling 没设过：不造条目
        recorded.insert("other".to_string(), scope(&["b"], &[]));
        let changed = narrow_descendants(&parents, &mut recorded, "p", &scope(&["a"], &[]));
        assert_eq!(recorded["c"], scope(&["a"], &[]));
        assert_eq!(recorded["g"], scope(&[], &[]));
        assert!(!recorded.contains_key("sibling"));
        assert_eq!(recorded["other"], scope(&["b"], &[]), "树外不受影响");
        assert_eq!(changed.len(), 2);
    }
}
