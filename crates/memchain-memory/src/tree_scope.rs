//! 父子孙对话记忆共享范围（纯逻辑，无 IO）。
//!
//! 三条可见性规则，检索时统一在此算范围，调用方只负责把
//! 会话 parent 链、共享组、开关状态喂进来：
//!
//! 1. **向上继承**：子/孙对话自动继承全部祖先的记忆（全量），
//!    不需要手动共享——新建子对话即生效。
//! 2. **向下汇总**：父对话默认能看到子孙的**关键记忆**
//!    （[`is_key_node`]：TAG 节点或 score>=55），普通 RAG
//!    片段不下行，避免子对话细节灌满父对话；可按对话关闭
//!    （`descendant_summary_on=false`）。
//! 3. **整棵树共享 / Ctrl+G 共享组**：共享组成员全量互见。
//!    整棵树共享组带 `tree_root`：成员按当前 parent 链动态
//!    展开为根的整棵子树，共享之后新建的子/孙对话自动加入，
//!    不靠建组时的成员快照。普通共享组（Ctrl+G 多选）仍按
//!    成员名单快照。
//!
//! 隔离底线：查无此会话时范围为空，绝不退回全局；parent 链
//! 成环时靠已见集合截断，不死循环。

use std::collections::{HashMap, HashSet};

/// 关键记忆判定：TAG 因果链节点（关键点/突破点）或高分节点。
/// 提炼口径 score>=55 即 TAG 关键点，手动节点默认 60 分也算
/// 关键点——用户亲手建的节点本就该被父对话汇总到。
pub fn is_key_node(kind: &str, score: i64) -> bool {
    kind.starts_with("TAG") || score >= 55
}

/// 一个共享组（普通组或整棵树共享组）。
#[derive(Debug, Clone, Default)]
pub struct ShareGroupRef {
    pub members: Vec<String>,
    /// 整棵树共享的根对话 id；普通 Ctrl+G 组为 None。
    pub tree_root: Option<String>,
}

/// 某对话的记忆可见范围：`full` 全量可见，`key_only` 只见
/// 关键记忆（子孙下行汇总）。两集合不重叠（full 优先）。
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MemoryScope {
    pub full: HashSet<String>,
    pub key_only: HashSet<String>,
}

impl MemoryScope {
    /// 该节点是否在范围内（key_only 会话只放关键记忆）。
    pub fn contains_node(&self, session_id: &str, kind: &str, score: i64) -> bool {
        self.full.contains(session_id)
            || (self.key_only.contains(session_id) && is_key_node(kind, score))
    }

    /// 全部涉及的会话 id（给引擎 session_ids 二次过滤用）。
    pub fn session_ids(&self) -> HashSet<String> {
        self.full.union(&self.key_only).cloned().collect()
    }

    pub fn is_empty(&self) -> bool {
        self.full.is_empty() && self.key_only.is_empty()
    }
}

/// 子女表：parent -> 直接子对话列表（只收 parent 在表内的边）。
fn children_map(parents: &HashMap<String, Option<String>>) -> HashMap<String, Vec<String>> {
    let mut kids: HashMap<String, Vec<String>> = HashMap::new();
    for (id, parent) in parents {
        if let Some(p) = parent {
            if p != id && parents.contains_key(p) {
                kids.entry(p.clone()).or_default().push(id.clone());
            }
        }
    }
    for list in kids.values_mut() {
        list.sort();
    }
    kids
}

/// 祖先链（不含自己，近到远，成环截断）。祖先会话已不在表内
/// （已删除）时不放行：其节点本应随删会话级联删除，残留的
/// 孤儿节点不许靠父链继续被子对话读到（隔离底线）。
pub fn ancestors_of(parents: &HashMap<String, Option<String>>, id: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen: HashSet<String> = HashSet::from([id.to_string()]);
    let mut cur = parents.get(id).cloned().flatten();
    while let Some(cid) = cur {
        if !parents.contains_key(&cid) || !seen.insert(cid.clone()) {
            break;
        }
        out.push(cid.clone());
        cur = parents.get(&cid).cloned().flatten();
    }
    out
}

/// 全部子孙（不含自己，广度优先，成环截断）。
pub fn descendants_of(parents: &HashMap<String, Option<String>>, id: &str) -> Vec<String> {
    let kids = children_map(parents);
    let mut out = Vec::new();
    let mut seen: HashSet<String> = HashSet::from([id.to_string()]);
    let mut queue: Vec<String> = kids.get(id).cloned().unwrap_or_default();
    let mut head = 0;
    while head < queue.len() {
        let cid = queue[head].clone();
        head += 1;
        if !seen.insert(cid.clone()) {
            continue;
        }
        out.push(cid.clone());
        if let Some(grand) = kids.get(&cid) {
            queue.extend(grand.iter().cloned());
        }
    }
    out
}

/// 整棵子树（自己 + 全部子孙）；根不存在时为空。
pub fn subtree_of(parents: &HashMap<String, Option<String>>, root: &str) -> Vec<String> {
    if !parents.contains_key(root) {
        return Vec::new();
    }
    let mut out = vec![root.to_string()];
    out.extend(descendants_of(parents, root));
    out
}

/// 算某对话的记忆可见范围。`parents` 为 id -> parent 全表，
/// `descendant_summary_on` 为该对话的「子孙关键记忆汇总」
/// 开关（默认开，调用方负责持久化）。
pub fn resolve_scope(
    parents: &HashMap<String, Option<String>>,
    groups: &[ShareGroupRef],
    session_id: &str,
    descendant_summary_on: bool,
) -> MemoryScope {
    if !parents.contains_key(session_id) {
        return MemoryScope::default();
    }
    let mut scope = MemoryScope::default();
    // 1. 自己 + 祖先全量（向上继承）
    scope.full.insert(session_id.to_string());
    scope.full.extend(ancestors_of(parents, session_id));
    // 2. 共享组全量互见。整棵树组只认当前子树动态展开，不认建组
    //    时的成员快照：快照里的会话后来移出树/被删，仍全量互见
    //    是权限残留（审计实测）；后建子孙不在快照里照样自动加入。
    //    普通组按成员名单，但已不存在的会话不放行（孤儿节点隔离）。
    for g in groups {
        match &g.tree_root {
            Some(root) => {
                let tree_members = subtree_of(parents, root);
                if tree_members.iter().any(|m| m == session_id) {
                    scope.full.extend(tree_members);
                }
            }
            None => {
                if g.members.iter().any(|m| m == session_id) {
                    scope.full.extend(
                        g.members
                            .iter()
                            .filter(|m| parents.contains_key(*m))
                            .cloned(),
                    );
                }
            }
        }
    }
    // 3. 子孙关键记忆下行汇总（默认开，可关）
    if descendant_summary_on {
        for d in descendants_of(parents, session_id) {
            if !scope.full.contains(&d) {
                scope.key_only.insert(d);
            }
        }
    }
    scope
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parents(pairs: &[(&str, Option<&str>)]) -> HashMap<String, Option<String>> {
        pairs
            .iter()
            .map(|(id, p)| (id.to_string(), p.map(|x| x.to_string())))
            .collect()
    }

    /// p ─┬─ c ── g（孙）
    ///    └─ s（c 的兄弟）
    /// other（无关对话）
    fn family() -> HashMap<String, Option<String>> {
        parents(&[
            ("p", None),
            ("c", Some("p")),
            ("g", Some("c")),
            ("s", Some("p")),
            ("other", None),
        ])
    }

    #[test]
    fn grandchild_inherits_all_ancestors() {
        let scope = resolve_scope(&family(), &[], "g", true);
        assert!(scope.full.contains("g"));
        assert!(scope.full.contains("c"), "孙见子（父）全量");
        assert!(scope.full.contains("p"), "孙见祖父全量");
        assert!(!scope.full.contains("s"), "孙不见叔辈");
        assert!(!scope.full.contains("other"));
        assert!(scope.key_only.is_empty(), "叶子无子孙汇总");
    }

    #[test]
    fn parent_sees_descendant_key_points_only_by_default() {
        let scope = resolve_scope(&family(), &[], "p", true);
        assert!(scope.full.contains("p"));
        assert!(!scope.full.contains("c") && !scope.full.contains("g"));
        assert!(scope.key_only.contains("c"));
        assert!(scope.key_only.contains("g"), "孙的关键点也汇总到祖父");
        assert!(scope.key_only.contains("s"));
        // 关键点放行，普通 RAG 片段不下行
        assert!(scope.contains_node("g", "TAG 关键点", 80));
        assert!(scope.contains_node("g", "TAG 突破点", 90));
        assert!(scope.contains_node("c", "手动节点", 60));
        assert!(!scope.contains_node("g", "RAG 语义点", 40));
        assert!(!scope.contains_node("other", "TAG 关键点", 80));
    }

    #[test]
    fn descendant_summary_can_be_turned_off() {
        let scope = resolve_scope(&family(), &[], "p", false);
        assert_eq!(scope.full, HashSet::from(["p".to_string()]));
        assert!(scope.key_only.is_empty());
        assert!(!scope.contains_node("c", "TAG 关键点", 80));
        // 关的是下行汇总，不影响子对话向上继承
        let child = resolve_scope(&family(), &[], "c", false);
        assert!(child.full.contains("p"));
    }

    #[test]
    fn child_sees_own_descendant_keys_but_not_sibling() {
        let scope = resolve_scope(&family(), &[], "c", true);
        assert!(scope.full.contains("p") && scope.full.contains("c"));
        assert!(scope.key_only.contains("g"));
        assert!(!scope.contains_node("s", "TAG 关键点", 80), "兄弟互不可见");
    }

    #[test]
    fn tree_share_covers_whole_subtree_and_later_children() {
        // 建组时只有 p/c 在快照里，g/s 是之后新建的
        let groups = vec![ShareGroupRef {
            members: vec!["p".into(), "c".into()],
            tree_root: Some("p".into()),
        }];
        // 后建的孙对话自动加入：全量见整棵树（含叔辈 s）
        let g = resolve_scope(&family(), &groups, "g", true);
        for id in ["p", "c", "g", "s"] {
            assert!(g.full.contains(id), "整棵树共享 g 应全量见 {id}");
        }
        assert!(!g.full.contains("other"));
        // 父对话在整棵树共享下全量见子孙（不再只是关键点）
        let p = resolve_scope(&family(), &groups, "p", false);
        assert!(p.full.contains("g") && p.full.contains("s"));
        assert!(p.contains_node("g", "RAG 语义点", 40));
        // 树外对话仍隔离
        let other = resolve_scope(&family(), &groups, "other", true);
        assert_eq!(other.full, HashSet::from(["other".to_string()]));
    }

    #[test]
    fn plain_share_group_still_snapshot_members() {
        // Ctrl+G 多选组：成员互见，非成员（哪怕是子对话）不自动加入
        let groups = vec![ShareGroupRef {
            members: vec!["c".into(), "other".into()],
            tree_root: None,
        }];
        let c = resolve_scope(&family(), &groups, "c", true);
        assert!(c.full.contains("other") && c.full.contains("p"));
        let other = resolve_scope(&family(), &groups, "other", true);
        assert!(other.full.contains("c"));
        assert!(!other.full.contains("g"), "普通组不带成员的子对话");
        assert!(!other.key_only.contains("g"));
    }

    #[test]
    fn unknown_session_and_cycles_are_safe() {
        let scope = resolve_scope(&family(), &[], "不存在", true);
        assert!(scope.is_empty(), "未知会话范围为空，不退回全局");
        let cyclic = parents(&[("a", Some("b")), ("b", Some("a")), ("c", Some("a"))]);
        let scope = resolve_scope(&cyclic, &[], "c", true);
        assert!(scope.full.contains("a") && scope.full.contains("b"));
        assert_eq!(descendants_of(&cyclic, "a").len(), 2);
        assert!(subtree_of(&cyclic, "不存在").is_empty());
    }

    #[test]
    fn key_node_definition() {
        assert!(is_key_node("TAG 关键点", 10));
        assert!(is_key_node("RAG 语义点", 55));
        assert!(!is_key_node("RAG 语义点", 54));
    }
}
