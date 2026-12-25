//! 存储层：schema 常量、SLC 层级分配（第一阶段纯逻辑）与 rusqlite
//! 实际读写（第二阶段，见 [`store`]）。建表 SQL 和层级口径与 sidecar
//! 现库共用同一份定义，避免两边漂移；数据文件格式兼容，旧库直接打开。

mod store;

pub use store::{
    now_ms, Account, Error, LayerStat, Message, Mistake, Node, Plugin, Provider, RecoveryInfo,
    MovePosition, Result, Session, SessionDeleteCounts, SessionPatch, SessionState, Store,
};

/// 转出 rusqlite，上层用 [`Store::with_connection`] 逃生口时与本层
/// 同一版本，不必自己再声明一份依赖对齐版本。
pub use rusqlite;

/// 建表 SQL：与 sidecar 启动时 `db.exec(...)` 同库兼容（数据文件格式
/// 兼容现库，迁移后旧库可直接打开）。全部 IF NOT EXISTS，可重复执行。
/// sessions 表多出 sort_order 列（左栏同级拖拽排序，旧库 ALTER 补列，
/// 默认 0 = 未手动排序、仍按 updated 倒序）。
/// plugins 表多出 category/source/scope/install_dir 四列（DSH 插件
/// 分类/来源/作用域/落盘目录）：新库直接带列，旧库由 store 打开时
/// ALTER 补列；sidecar 的显式列 INSERT 不受影响。
pub const SCHEMA_SQL: &str = "\
CREATE TABLE IF NOT EXISTS accounts(email TEXT PRIMARY KEY, pass_hash TEXT, salt TEXT, created INTEGER);
CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, title TEXT, parent TEXT, pinned INTEGER DEFAULT 0,
archived INTEGER DEFAULT 0, goal TEXT DEFAULT '', work_path TEXT DEFAULT '', created INTEGER, updated INTEGER,
sort_order INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT,
text TEXT, meta TEXT DEFAULT '', created INTEGER);
CREATE TABLE IF NOT EXISTS nodes(id TEXT PRIMARY KEY, session_id TEXT, title TEXT, body TEXT, kind TEXT,
tags TEXT DEFAULT '[]', sem_keys TEXT DEFAULT '[]', score INTEGER DEFAULT 0, layer TEXT DEFAULT 'L1',
parent TEXT, created INTEGER);
CREATE TABLE IF NOT EXISTS providers(id TEXT PRIMARY KEY, name TEXT, base_url TEXT, models TEXT DEFAULT '[]',
key_tail TEXT DEFAULT '', custom INTEGER DEFAULT 0, updated INTEGER);
CREATE TABLE IF NOT EXISTS plugins(name TEXT PRIMARY KEY, version TEXT DEFAULT '', manifest TEXT DEFAULT '{}',
enabled INTEGER DEFAULT 1, installed_at INTEGER, category TEXT DEFAULT '', source TEXT DEFAULT '',
scope TEXT DEFAULT '', install_dir TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS mistakes(id TEXT PRIMARY KEY, node_id TEXT, session_id TEXT,
wrong TEXT, correct TEXT DEFAULT '', source TEXT DEFAULT '', created INTEGER);
CREATE INDEX IF NOT EXISTS idx_mistake_node ON mistakes(node_id, created);
CREATE INDEX IF NOT EXISTS idx_msg_sess ON messages(session_id, id);
CREATE INDEX IF NOT EXISTS idx_node_sess ON nodes(session_id, created);
";

/// 打开数据库时的 PRAGMA（WAL + 忙等，与 sidecar 一致）。
pub const PRAGMA_SQL: &str = "PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;";

/// 全部业务表名（schema 完整性自检/迁移校验用）。
pub const TABLES: &[&str] = &[
    "accounts",
    "sessions",
    "messages",
    "nodes",
    "providers",
    "plugins",
    "kv",
    "mistakes",
];

/// SLC 分层：L1 近期原文 / L2 摘要 / L3 索引。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Layer {
    L1,
    L2,
    L3,
}

impl Layer {
    pub fn as_str(&self) -> &'static str {
        match self {
            Layer::L1 => "L1",
            Layer::L2 => "L2",
            Layer::L3 => "L3",
        }
    }

    pub fn parse(s: &str) -> Option<Layer> {
        match s {
            "L1" => Some(Layer::L1),
            "L2" => Some(Layer::L2),
            "L3" => Some(Layer::L3),
            _ => None,
        }
    }

    /// 该层形态相对原文的 token 占比（L1 全量 / L2 1/4 / L3 1/16，
    /// 与 sidecar SLC 降级回收的 formTokens 口径一致）。
    pub fn token_factor(&self) -> f64 {
        match self {
            Layer::L1 => 1.0,
            Layer::L2 => 0.25,
            Layer::L3 => 0.0625,
        }
    }

    /// 注入对话时该层正文截断上限（字符数，与 sidecar capOf 一致）。
    pub fn inject_cap_chars(&self) -> usize {
        match self {
            Layer::L1 => 800,
            Layer::L2 => 240,
            Layer::L3 => 80,
        }
    }
}

impl From<memchain_memory::SlcLayer> for Layer {
    fn from(l: memchain_memory::SlcLayer) -> Layer {
        match l {
            memchain_memory::SlcLayer::L1 => Layer::L1,
            memchain_memory::SlcLayer::L2 => Layer::L2,
            memchain_memory::SlcLayer::L3 => Layer::L3,
        }
    }
}

impl From<Layer> for memchain_memory::SlcLayer {
    fn from(l: Layer) -> memchain_memory::SlcLayer {
        match l {
            Layer::L1 => memchain_memory::SlcLayer::L1,
            Layer::L2 => memchain_memory::SlcLayer::L2,
            Layer::L3 => memchain_memory::SlcLayer::L3,
        }
    }
}

/// 按新近排名分配层级（旧固定数量口径，仅保留兼容/对照）：
/// rank < 4 → L1，rank < 12 → L2，其余 L3。0.4.7 起提炼后
/// 分层走全库 1M 预算口径（`Store::apply_slc_budget_layers`，
/// memchain-memory `plan_budget_layers`），不再按会话固定数量。
pub fn layer_for_rank(rank: usize) -> Layer {
    if rank < 4 {
        Layer::L1
    } else if rank < 12 {
        Layer::L2
    } else {
        Layer::L3
    }
}

/// 批量层级分配：输入按新近排序的节点 id，输出 (id, layer) 同序。
pub fn assign_layers<'a>(ranked_ids: &[&'a str]) -> Vec<(&'a str, Layer)> {
    ranked_ids
        .iter()
        .enumerate()
        .map(|(rank, id)| (*id, layer_for_rank(rank)))
        .collect()
}

/// 某层形态的 token 估算：`ceil(max(1, 正文字符数) * 占比)`
/// （与 sidecar formTokens 一致，正文长度按 JS length 计由调用方传入）。
pub fn form_tokens(body_js_len: usize, layer: Layer) -> u64 {
    ((body_js_len.max(1) as f64) * layer.token_factor()).ceil() as u64
}

/// SLC 工作预算默认值（1M token，申报口径；与 /api/memory/slc 一致）。
pub const DEFAULT_BUDGET_TOKENS: u64 = memchain_memory::SLC_DEFAULT_BUDGET_TOKENS;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn schema_covers_all_tables_and_indexes() {
        for t in TABLES {
            assert!(
                SCHEMA_SQL.contains(&format!("CREATE TABLE IF NOT EXISTS {t}(")),
                "schema 缺表 {t}"
            );
        }
        for idx in ["idx_mistake_node", "idx_msg_sess", "idx_node_sess"] {
            assert!(SCHEMA_SQL.contains(idx), "schema 缺索引 {idx}");
        }
        // 节点/记错本字段与记忆引擎契约对齐
        for col in ["sem_keys", "layer", "parent", "node_id", "wrong", "correct"] {
            assert!(SCHEMA_SQL.contains(col), "schema 缺字段 {col}");
        }
    }

    #[test]
    fn layer_assignment_boundaries() {
        assert_eq!(layer_for_rank(0), Layer::L1);
        assert_eq!(layer_for_rank(3), Layer::L1);
        assert_eq!(layer_for_rank(4), Layer::L2);
        assert_eq!(layer_for_rank(11), Layer::L2);
        assert_eq!(layer_for_rank(12), Layer::L3);
        assert_eq!(layer_for_rank(999), Layer::L3);
        let ids: Vec<String> = (0..15).map(|i| format!("n{i}")).collect();
        let refs: Vec<&str> = ids.iter().map(|s| s.as_str()).collect();
        let assigned = assign_layers(&refs);
        assert_eq!(assigned.iter().filter(|x| x.1 == Layer::L1).count(), 4);
        assert_eq!(assigned.iter().filter(|x| x.1 == Layer::L2).count(), 8);
        assert_eq!(assigned.iter().filter(|x| x.1 == Layer::L3).count(), 3);
    }

    #[test]
    fn form_tokens_and_caps() {
        assert_eq!(form_tokens(100, Layer::L1), 100);
        assert_eq!(form_tokens(100, Layer::L2), 25);
        assert_eq!(form_tokens(100, Layer::L3), 7); // ceil(6.25)
        assert_eq!(form_tokens(0, Layer::L3), 1); // max(1, len) 兜底
        assert_eq!(Layer::L1.inject_cap_chars(), 800);
        assert_eq!(Layer::parse("L2"), Some(Layer::L2));
        assert_eq!(Layer::parse("L9"), None);
    }
}
