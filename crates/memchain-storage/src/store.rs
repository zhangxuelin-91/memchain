//! SQLite 存储实现（迁移第二阶段）：rusqlite（bundled）读写与 sidecar
//! `node:sqlite` 现库完全兼容的数据文件（同一份 [`SCHEMA_SQL`] /
//! [`PRAGMA_SQL`]，表名、列名、默认值、索引逐字一致，旧库直接打开）。
//!
//! 语义对齐 sidecar/server.mjs 的实际用法，而不是另起一套：
//! - 打开：先 `PRAGMA integrity_check`，再 WAL + busy_timeout，再建表；
//!   坏库（完整性失败 / 不是数据库 / 页损坏）改名保留为
//!   `<db>.corrupt-<毫秒时间戳>`（含 `-wal`/`-shm` 后缀件）后重建新库，
//!   并通过 [`Store::recovered`] 把恢复信息报给上层（对应 sidecar 的
//!   `dbRecovered`）。权限类错误（目录不可写、路径是目录等）不改名、
//!   直接报错，避免把好库挪走。
//! - 各表 upsert 的冲突更新字段与 sidecar 对应路由逐条一致（见各方法
//!   文档），例如会话 POST 只更新 title/parent/updated，前端状态同步
//!   则更新 pinned/archived/goal 等；插件重装只更新 version/manifest，
//!   保留 enabled/installed_at。
//! - 时间戳一律由调用方传入（毫秒，对应 JS `Date.now()`），存储层不
//!   自作主张取时钟，保证可测、与上层同一时刻口径；[`now_ms`] 是给
//!   调用方的便利函数。
//! - `tags`/`sem_keys`/`models`/`manifest` 在库里是 JSON 文本，本层
//!   原样存取不解析（与 sidecar 一致），解析归上层。
//! - 读旧库时可空列用 COALESCE 兜底默认值（title ''、tags '[]'、
//!   layer 'L1' 等），历史 NULL 行不会让读取失败。
//!
//! 并发：内部 `Mutex<Connection>`，`Store` 可跨线程共享（Sync），
//! 写操作串行化；多步写（删会话级联、状态同步、删节点断链修复等）
//! 在单个事务内完成。

use std::ffi::OsString;
use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OptionalExtension, Params, Row};

use crate::{Layer, PRAGMA_SQL, SCHEMA_SQL, TABLES};

/// 存储层错误。
#[derive(Debug)]
pub enum Error {
    /// rusqlite / SQLite 错误（约束冲突、只读、无法打开等）。
    Sqlite(rusqlite::Error),
    /// 文件系统错误（建目录、坏库改名等）。
    Io(std::io::Error),
    /// 完整性检查未通过（`PRAGMA integrity_check` 返回非 ok）。
    /// `Store::open` 遇到它会走改名重建，不会把这个错误抛给调用方；
    /// 只有重建后的新库仍不完整时才会以此形式返回。
    Corrupt { detail: String },
    /// 业务规则拒绝（如对话拖拽调层级的同级规则/防环），
    /// 文案直接给用户看，上层映射 400 而不是 500。
    Invalid(String),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::Sqlite(e) => write!(f, "SQLite 错误：{e}"),
            Error::Io(e) => write!(f, "文件错误：{e}"),
            Error::Corrupt { detail } => write!(f, "数据库完整性检查失败：{detail}"),
            Error::Invalid(msg) => write!(f, "{msg}"),
        }
    }
}

impl std::error::Error for Error {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Error::Sqlite(e) => Some(e),
            Error::Io(e) => Some(e),
            Error::Corrupt { .. } | Error::Invalid(_) => None,
        }
    }
}

impl From<rusqlite::Error> for Error {
    fn from(e: rusqlite::Error) -> Self {
        Error::Sqlite(e)
    }
}

impl From<std::io::Error> for Error {
    fn from(e: std::io::Error) -> Self {
        Error::Io(e)
    }
}

pub type Result<T> = std::result::Result<T, Error>;

/// 当前毫秒时间戳（对应 JS `Date.now()`），给调用方填 created/updated。
pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 坏库改名重建的恢复信息（对应 sidecar `dbRecovered`，上层据此提示用户）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecoveryInfo {
    /// 恢复发生的毫秒时间戳。
    pub at_ms: i64,
    /// 坏库改名后的路径（`<原路径>.corrupt-<时间戳>`）。
    pub corrupt_path: PathBuf,
    /// 给用户看的提示（与 sidecar 原文一致）。
    pub hint: String,
}

// ---------- 行类型（字段与表列一一对应） ----------

/// sessions 行。`parent` 是父会话 id（会话树），无父为 None；
/// `sort_order` 是同级（同一 parent）内拖拽排序号，默认 0
/// 表示未手动排序（同级内仍按 updated 倒序，见 list_sessions）。
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Session {
    pub id: String,
    pub title: String,
    pub parent: Option<String>,
    pub pinned: bool,
    pub archived: bool,
    pub goal: String,
    pub work_path: String,
    pub created: i64,
    pub updated: i64,
    pub sort_order: i64,
}

/// 对话拖拽调层级的落点（左栏同级规则，Avery 2026-12-25：
/// 「对话可以拖动调层级，只能在同一级别跨调用」）。
/// 同级 = 在会话树里的 depth 相等（顶层 0、一级子对话 1、…）。
/// - Before/After：拖到同级对话上/下沿，成为它的同级（换到
///   它的 parent 下）并排在它前/后——跨父级移动只许同级之间；
/// - Child：拖到同级对话中间，成为它的子对话（只降一级）；
/// - Root：拖到根区升为顶层——只收顶层（排到顶层末尾）与
///   一级子对话（升一级到顶层），深层子对话不许跳级直达顶层；
/// - Up：拖到「升一级」区，挂到祖父对话下（只升一级，深层
///   对话逐级上移的唯一通道，防乱层）。
/// 防环：目标是自己或自己后代一律拒绝（见 move_session）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MovePosition {
    Before,
    After,
    Child,
    Root,
    Up,
}

/// 会话 PATCH 字段（对应 sidecar `PATCH /api/sessions/:id` 的可改字段；
/// None 表示不改，全部 None 时不触碰 updated，与 sidecar 一致）。
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct SessionPatch {
    pub title: Option<String>,
    pub pinned: Option<bool>,
    pub archived: Option<bool>,
    pub goal: Option<String>,
    pub work_path: Option<String>,
}

/// messages 行。`id` 自增，插入时传 0 即可（由库分配）。
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Message {
    pub id: i64,
    pub session_id: String,
    pub role: String,
    pub text: String,
    pub meta: String,
    pub created: i64,
}

/// nodes 行（记忆节点）。`tags`/`sem_keys` 为 JSON 数组文本，`layer`
/// 为 "L1"/"L2"/"L3"，`parent` 为链式父节点 id。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Node {
    pub id: String,
    pub session_id: String,
    pub title: String,
    pub body: String,
    pub kind: String,
    pub tags: String,
    pub sem_keys: String,
    pub score: i64,
    pub layer: String,
    pub parent: Option<String>,
    pub created: i64,
}

impl Default for Node {
    fn default() -> Self {
        Node {
            id: String::new(),
            session_id: String::new(),
            title: String::new(),
            body: String::new(),
            kind: String::new(),
            tags: "[]".to_string(),
            sem_keys: "[]".to_string(),
            score: 0,
            layer: Layer::L1.as_str().to_string(),
            parent: None,
            created: 0,
        }
    }
}

/// providers 行。密钥纪律不变：库里只有 `key_tail` 尾号，真实密钥
/// 在凭据文件/环境变量，存储层不接触。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Provider {
    pub id: String,
    pub name: String,
    pub base_url: String,
    /// JSON 数组文本（模型 id 列表）。
    pub models: String,
    pub key_tail: String,
    pub custom: bool,
    pub updated: i64,
}

impl Default for Provider {
    fn default() -> Self {
        Provider {
            id: String::new(),
            name: String::new(),
            base_url: String::new(),
            models: "[]".to_string(),
            key_tail: String::new(),
            custom: false,
            updated: 0,
        }
    }
}

/// plugins 行。`manifest` 为 JSON 文本；`category`/`source` 为
/// 市场分类与安装来源（筛选走落库字段，不靠前端硬编码目录）；
/// `scope` 为作用域白名单 JSON 数组文本（空串 = 全部对话，
/// `[]` = 哪都不作用）；`install_dir` 为 bundle 落盘目录
/// （本地导入原目录 / tarball 解包目录，空 = 只登记未落盘）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Plugin {
    pub name: String,
    pub version: String,
    pub manifest: String,
    pub enabled: bool,
    pub installed_at: i64,
    pub category: String,
    pub source: String,
    pub scope: String,
    pub install_dir: String,
}

impl Default for Plugin {
    fn default() -> Self {
        Plugin {
            name: String::new(),
            version: String::new(),
            manifest: "{}".to_string(),
            enabled: true,
            installed_at: 0,
            category: String::new(),
            source: String::new(),
            scope: String::new(),
            install_dir: String::new(),
        }
    }
}

/// mistakes 行（记错本）：错误说法与纠正说法成对记录。
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Mistake {
    pub id: String,
    pub node_id: Option<String>,
    pub session_id: Option<String>,
    pub wrong: String,
    pub correct: String,
    pub source: String,
    pub created: i64,
}

/// accounts 行。邮箱小写归一、密码哈希（scrypt）归账号层，本层原样存取。
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Account {
    pub email: String,
    pub pass_hash: String,
    pub salt: String,
    pub created: i64,
}

/// SLC 分层统计一行（对应 sidecar `/api/memory/slc` 的 layers）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LayerStat {
    pub layer: String,
    pub count: i64,
    /// 该层节点正文总长度（SQLite LENGTH，文本按字符计，与 sidecar 一致）。
    pub bytes: i64,
}

/// 前端状态同步的一个会话包（对应 sidecar `PUT /api/state` 拆表同步）。
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct SessionState {
    pub session: Session,
    pub messages: Vec<Message>,
    pub nodes: Vec<Node>,
}

/// 删会话级联删除计数。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct SessionDeleteCounts {
    pub messages: usize,
    pub nodes: usize,
    pub session: bool,
}

// ---------- 列清单（COALESCE 兜底历史 NULL 行） ----------

const SESSION_COLS: &str = "id, COALESCE(title,''), parent, COALESCE(pinned,0), \
COALESCE(archived,0), COALESCE(goal,''), COALESCE(work_path,''), \
COALESCE(created,0), COALESCE(updated,0), COALESCE(sort_order,0)";
const MESSAGE_COLS: &str =
    "id, COALESCE(session_id,''), COALESCE(role,''), COALESCE(text,''), COALESCE(meta,''), COALESCE(created,0)";
const NODE_COLS: &str = "id, COALESCE(session_id,''), COALESCE(title,''), COALESCE(body,''), \
COALESCE(kind,''), COALESCE(tags,'[]'), COALESCE(sem_keys,'[]'), COALESCE(score,0), \
COALESCE(layer,'L1'), parent, COALESCE(created,0)";
const PROVIDER_COLS: &str = "id, COALESCE(name,''), COALESCE(base_url,''), COALESCE(models,'[]'), \
COALESCE(key_tail,''), COALESCE(custom,0), COALESCE(updated,0)";
const PLUGIN_COLS: &str =
    "name, COALESCE(version,''), COALESCE(manifest,'{}'), COALESCE(enabled,1), \
COALESCE(installed_at,0), COALESCE(category,''), COALESCE(source,''), COALESCE(scope,''), \
COALESCE(install_dir,'')";
const MISTAKE_COLS: &str = "id, node_id, session_id, COALESCE(wrong,''), COALESCE(correct,''), \
COALESCE(source,''), COALESCE(created,0)";
const ACCOUNT_COLS: &str = "email, COALESCE(pass_hash,''), COALESCE(salt,''), COALESCE(created,0)";

fn session_from_row(row: &Row<'_>) -> rusqlite::Result<Session> {
    Ok(Session {
        id: row.get(0)?,
        title: row.get(1)?,
        parent: row.get(2)?,
        pinned: row.get::<_, i64>(3)? != 0,
        archived: row.get::<_, i64>(4)? != 0,
        goal: row.get(5)?,
        work_path: row.get(6)?,
        created: row.get(7)?,
        updated: row.get(8)?,
        sort_order: row.get(9)?,
    })
}

fn message_from_row(row: &Row<'_>) -> rusqlite::Result<Message> {
    Ok(Message {
        id: row.get(0)?,
        session_id: row.get(1)?,
        role: row.get(2)?,
        text: row.get(3)?,
        meta: row.get(4)?,
        created: row.get(5)?,
    })
}

fn node_from_row(row: &Row<'_>) -> rusqlite::Result<Node> {
    Ok(Node {
        id: row.get(0)?,
        session_id: row.get(1)?,
        title: row.get(2)?,
        body: row.get(3)?,
        kind: row.get(4)?,
        tags: row.get(5)?,
        sem_keys: row.get(6)?,
        score: row.get(7)?,
        layer: row.get(8)?,
        parent: row.get(9)?,
        created: row.get(10)?,
    })
}

fn provider_from_row(row: &Row<'_>) -> rusqlite::Result<Provider> {
    Ok(Provider {
        id: row.get(0)?,
        name: row.get(1)?,
        base_url: row.get(2)?,
        models: row.get(3)?,
        key_tail: row.get(4)?,
        custom: row.get::<_, i64>(5)? != 0,
        updated: row.get(6)?,
    })
}

fn plugin_from_row(row: &Row<'_>) -> rusqlite::Result<Plugin> {
    Ok(Plugin {
        name: row.get(0)?,
        version: row.get(1)?,
        manifest: row.get(2)?,
        enabled: row.get::<_, i64>(3)? != 0,
        installed_at: row.get(4)?,
        category: row.get(5)?,
        source: row.get(6)?,
        scope: row.get(7)?,
        install_dir: row.get(8)?,
    })
}

fn mistake_from_row(row: &Row<'_>) -> rusqlite::Result<Mistake> {
    Ok(Mistake {
        id: row.get(0)?,
        node_id: row.get(1)?,
        session_id: row.get(2)?,
        wrong: row.get(3)?,
        correct: row.get(4)?,
        source: row.get(5)?,
        created: row.get(6)?,
    })
}

fn account_from_row(row: &Row<'_>) -> rusqlite::Result<Account> {
    Ok(Account {
        email: row.get(0)?,
        pass_hash: row.get(1)?,
        salt: row.get(2)?,
        created: row.get(3)?,
    })
}

fn query_all<T, P: Params>(
    conn: &Connection,
    sql: &str,
    params: P,
    map: fn(&Row<'_>) -> rusqlite::Result<T>,
) -> Result<Vec<T>> {
    let mut stmt = conn.prepare(sql)?;
    let rows = stmt.query_map(params, map)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

fn query_one<T, P: Params>(
    conn: &Connection,
    sql: &str,
    params: P,
    map: fn(&Row<'_>) -> rusqlite::Result<T>,
) -> Result<Option<T>> {
    let mut stmt = conn.prepare(sql)?;
    Ok(stmt.query_row(params, map).optional()?)
}

/// 旧库 plugins 表补列（category/source/scope/install_dir）：
/// SCHEMA_SQL 的 CREATE IF NOT EXISTS 对已存在的旧表不加列，
/// 这里查 table_info 缺哪列补哪列，已有数据不动。
fn migrate_plugins_columns(conn: &Connection) -> Result<()> {
    let mut stmt = conn.prepare("PRAGMA table_info(plugins)")?;
    let cols: Vec<String> = stmt
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for col in ["category", "source", "scope", "install_dir"] {
        if !cols.iter().any(|c| c == col) {
            conn.execute_batch(&format!(
                "ALTER TABLE plugins ADD COLUMN {col} TEXT DEFAULT ''"
            ))?;
        }
    }
    Ok(())
}

/// 旧库 sessions 表补 sort_order 列（同级拖拽排序）：
/// 缺列才 ALTER，默认值 0，已有对话顺序口径不变。
fn migrate_sessions_columns(conn: &Connection) -> Result<()> {
    let mut stmt = conn.prepare("PRAGMA table_info(sessions)")?;
    let cols: Vec<String> = stmt
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if !cols.iter().any(|c| c == "sort_order") {
        conn.execute_batch(
            "ALTER TABLE sessions ADD COLUMN sort_order INTEGER DEFAULT 0",
        )?;
    }
    Ok(())
}

fn bool_int(b: bool) -> i64 {
    if b {
        1
    } else {
        0
    }
}

// ---------- Store ----------

/// SQLite 存储句柄。文件库用 [`Store::open`]，内存库（测试/临时）用
/// [`Store::open_in_memory`]。
pub struct Store {
    conn: Mutex<Connection>,
    path: Option<PathBuf>,
    recovered: Option<RecoveryInfo>,
}

impl Store {
    /// 打开（不存在则创建）文件数据库，兼容 sidecar 现库文件。
    ///
    /// 流程与 sidecar `openDb()` 一致：完整性检查 → WAL/busy_timeout →
    /// 建表（IF NOT EXISTS，旧库缺的表自动补齐、已有数据不动）。
    /// 坏库改名保留为 `<path>.corrupt-<毫秒>`（含 `-wal`/`-shm`）后
    /// 重建，恢复信息见 [`Store::recovered`]；非损坏类错误（权限、
    /// 路径是目录等）直接返回错误，不动原文件。父目录不存在时自动创建
    /// （对应 sidecar 启动时 mkdir dataDir）。
    pub fn open(path: impl AsRef<Path>) -> Result<Store> {
        let path = path.as_ref().to_path_buf();
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)?;
            }
        }
        match Self::try_open(&path) {
            Ok(conn) => Ok(Store {
                conn: Mutex::new(conn),
                path: Some(path),
                recovered: None,
            }),
            Err(e) if is_corruption(&e) => {
                let (conn, info) = Self::recover(&path)?;
                Ok(Store {
                    conn: Mutex::new(conn),
                    path: Some(path),
                    recovered: Some(info),
                })
            }
            Err(e) => Err(e),
        }
    }

    /// 打开内存数据库（同样的 PRAGMA 与建表；journal_mode 在内存库上
    /// 实际为 memory，WAL 仅对文件库生效）。
    pub fn open_in_memory() -> Result<Store> {
        let conn = Connection::open_in_memory()?;
        conn.execute_batch(PRAGMA_SQL)?;
        conn.execute_batch(SCHEMA_SQL)?;
        migrate_plugins_columns(&conn)?;
        migrate_sessions_columns(&conn)?;
        Ok(Store {
            conn: Mutex::new(conn),
            path: None,
            recovered: None,
        })
    }

    fn try_open(path: &Path) -> Result<Connection> {
        let conn = Connection::open(path)?;
        check_integrity(&conn)?;
        conn.execute_batch(PRAGMA_SQL)?;
        conn.execute_batch(SCHEMA_SQL)?;
        migrate_plugins_columns(&conn)?;
        migrate_sessions_columns(&conn)?;
        Ok(conn)
    }

    /// 坏库改名保留并重建新库（sidecar openDb 的 catch 分支）。
    fn recover(path: &Path) -> Result<(Connection, RecoveryInfo)> {
        let ts = now_ms();
        // 同一毫秒内已有同名坏库时加序号，避免覆盖已保留的坏库。
        let mut corrupt_path = append_suffix(path, &format!(".corrupt-{ts}"));
        let mut n = 1;
        while corrupt_path.exists() {
            corrupt_path = append_suffix(path, &format!(".corrupt-{ts}-{n}"));
            n += 1;
        }
        for suf in ["", "-wal", "-shm"] {
            let src = append_suffix(path, suf);
            let dst = append_suffix(&corrupt_path, suf);
            match std::fs::rename(&src, &dst) {
                Ok(()) => {}
                // -wal/-shm 不存在是常态；主文件不存在则说明无库可保留，
                // 把错误抛出去而不是凭空建库掩盖问题。
                Err(e) if e.kind() == std::io::ErrorKind::NotFound && !suf.is_empty() => {}
                Err(e) => return Err(Error::Io(e)),
            }
        }
        let conn = Self::try_open(path)?;
        Ok((
            conn,
            RecoveryInfo {
                at_ms: ts,
                corrupt_path,
                hint: "数据库损坏已重建，坏库已改名保留在数据目录（memchain.db.corrupt-*），旧对话可能不在了"
                    .to_string(),
            },
        ))
    }

    /// 本次打开是否发生了坏库改名重建（对应 sidecar `dbRecovered`）。
    pub fn recovered(&self) -> Option<&RecoveryInfo> {
        self.recovered.as_ref()
    }

    /// 数据库文件路径（内存库为 None）。
    pub fn path(&self) -> Option<&Path> {
        self.path.as_deref()
    }

    fn lock(&self) -> MutexGuard<'_, Connection> {
        // 某次调用 panic 不应让存储永久不可用：SQLite 连接本身仍可继续用，
        // 取回被毒化的 guard 而不是连环报错。
        self.conn.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// 逃生口：在锁内直接用 rusqlite 连接（上层临时查询/迁移脚本）。
    /// 常规读写请用本层方法，保证语义与 sidecar 一致。
    pub fn with_connection<R>(&self, f: impl FnOnce(&Connection) -> Result<R>) -> Result<R> {
        f(&self.lock())
    }

    /// 逃生口（可变）：需要自开事务时用。注意不要在闭包里再调用
    /// `Store` 的方法，会死锁在同一把 Mutex 上。
    pub fn with_connection_mut<R>(
        &self,
        f: impl FnOnce(&mut Connection) -> Result<R>,
    ) -> Result<R> {
        f(&mut self.lock())
    }

    /// 完整性检查：全部行均为 "ok" 才算通过。
    pub fn integrity_ok(&self) -> Result<bool> {
        match check_integrity(&self.lock()) {
            Ok(()) => Ok(true),
            Err(Error::Corrupt { .. }) => Ok(false),
            Err(e) => Err(e),
        }
    }

    /// 缺失的业务表（正常打开后应为空；旧库补表后的自检用）。
    pub fn missing_tables(&self) -> Result<Vec<&'static str>> {
        let conn = self.lock();
        let present: Vec<String> = query_all(
            &conn,
            "SELECT name FROM sqlite_master WHERE type='table'",
            params![],
            |row| row.get(0),
        )?;
        Ok(TABLES
            .iter()
            .filter(|t| !present.iter().any(|p| p == *t))
            .copied()
            .collect())
    }

    /// 各业务表行数（健康检查/状态上报用）。
    pub fn table_counts(&self) -> Result<Vec<(&'static str, i64)>> {
        let conn = self.lock();
        let mut out = Vec::with_capacity(TABLES.len());
        for t in TABLES {
            // 表名来自常量白名单，非外部输入拼接。
            let count: i64 =
                conn.query_row(&format!("SELECT COUNT(*) FROM {t}"), params![], |row| {
                    row.get(0)
                })?;
            out.push((*t, count));
        }
        Ok(out)
    }
}

/// `PRAGMA integrity_check`：任一行非 "ok" 即判定损坏（sidecar 只看
/// 第一行；多行报错时第一行同样非 ok，结论一致，这里更严格）。
fn check_integrity(conn: &Connection) -> Result<()> {
    let mut stmt = conn.prepare("PRAGMA integrity_check")?;
    let rows = stmt.query_map(params![], |row| row.get::<_, String>(0))?;
    let mut problems = Vec::new();
    for row in rows {
        let value = row?;
        if value != "ok" {
            problems.push(value);
        }
    }
    if problems.is_empty() {
        Ok(())
    } else {
        Err(Error::Corrupt {
            detail: problems.join("; "),
        })
    }
}

/// 是否属于「坏库」类错误（触发改名重建）。权限/路径类错误不算，
/// 不挪动用户文件。
fn is_corruption(e: &Error) -> bool {
    match e {
        Error::Corrupt { .. } => true,
        Error::Sqlite(rusqlite::Error::SqliteFailure(ffi, _)) => matches!(
            ffi.code,
            rusqlite::ffi::ErrorCode::DatabaseCorrupt | rusqlite::ffi::ErrorCode::NotADatabase
        ),
        _ => false,
    }
}

fn append_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut s: OsString = path.as_os_str().to_os_string();
    s.push(suffix);
    PathBuf::from(s)
}

// ---------- sessions ----------

impl Store {
    /// 新建/更新会话（sidecar `POST /api/sessions` 语义）：冲突时只更新
    /// title、parent（新 parent 为 None 时保留旧值）、updated；
    /// pinned/archived/goal/work_path/created/sort_order 不被覆盖
    /// （同 id 重建不许把拖拽排好的同级顺序清零）。
    pub fn upsert_session(&self, s: &Session) -> Result<()> {
        self.lock().execute(
            "INSERT INTO sessions(id,title,parent,pinned,archived,goal,work_path,created,updated,sort_order)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)
             ON CONFLICT(id) DO UPDATE SET title=excluded.title,
             parent=COALESCE(excluded.parent,parent),updated=excluded.updated",
            params![
                s.id,
                s.title,
                s.parent,
                bool_int(s.pinned),
                bool_int(s.archived),
                s.goal,
                s.work_path,
                s.created,
                s.updated,
                s.sort_order
            ],
        )?;
        Ok(())
    }

    pub fn get_session(&self, id: &str) -> Result<Option<Session>> {
        query_one(
            &self.lock(),
            &format!("SELECT {SESSION_COLS} FROM sessions WHERE id=?1"),
            params![id],
            session_from_row,
        )
    }

    pub fn session_exists(&self, id: &str) -> Result<bool> {
        let conn = self.lock();
        Ok(query_one(
            &conn,
            "SELECT 1 FROM sessions WHERE id=?1",
            params![id],
            |row| row.get::<_, i64>(0),
        )?
        .is_some())
    }

    /// 会话标题（sidecar sessionTitle 的取数部分；不存在返回 None，
    /// 回退到 id 的展示逻辑归上层）。
    pub fn session_title(&self, id: &str) -> Result<Option<String>> {
        let conn = self.lock();
        query_one(
            &conn,
            "SELECT COALESCE(title,'') FROM sessions WHERE id=?1",
            params![id],
            |row| row.get(0),
        )
    }

    /// 全部会话：置顶优先，其次同级拖拽排序号 sort_order，
    /// 未手动排序（同为 0）时最近更新优先（旧口径不变）。
    /// 前端左栏按同一口径在每个同级组内排序（sessionTree.ts）。
    pub fn list_sessions(&self) -> Result<Vec<Session>> {
        query_all(
            &self.lock(),
            &format!(
                "SELECT {SESSION_COLS} FROM sessions \
                 ORDER BY pinned DESC, COALESCE(sort_order,0) ASC, updated DESC, id ASC"
            ),
            params![],
            session_from_row,
        )
    }

    /// PATCH 会话字段并刷新 updated（sidecar `PATCH /api/sessions/:id`）。
    /// patch 全 None 时不写库（updated 不动），仅报告会话是否存在。
    pub fn patch_session(&self, id: &str, patch: &SessionPatch, updated_ms: i64) -> Result<bool> {
        if patch.title.is_none()
            && patch.pinned.is_none()
            && patch.archived.is_none()
            && patch.goal.is_none()
            && patch.work_path.is_none()
        {
            return self.session_exists(id);
        }
        let n = self.lock().execute(
            "UPDATE sessions SET title=COALESCE(?1,title), pinned=COALESCE(?2,pinned),
             archived=COALESCE(?3,archived), goal=COALESCE(?4,goal),
             work_path=COALESCE(?5,work_path), updated=?6 WHERE id=?7",
            params![
                patch.title,
                patch.pinned.map(bool_int),
                patch.archived.map(bool_int),
                patch.goal,
                patch.work_path,
                updated_ms,
                id
            ],
        )?;
        Ok(n > 0)
    }

    /// 对话拖拽调层级（单事务）：按同级规则校验后改 parent 并
    /// 重编号受影响的两个同级组（旧 parent 组 + 新 parent 组）
    /// 的 sort_order 为 0..n，返回全部会话（list_sessions 口径）。
    /// `target_id` 为 Before/After/Child 的落点对话，Root/Up 传 None。
    /// `expect_parent`/`expect_order` 是前端按同一规则算出的预期
    /// 结果（parentId/order），给了就必须与后端算出的一致，
    /// 不一致说明拖拽期间树已变化，拒绝并让前端刷新重拖，
    /// 不许静默落到别的位置。规则见 [`MovePosition`]；
    /// 校验失败回 [`Error::Invalid`]（中文原因），库里不留半截改动。
    pub fn move_session(
        &self,
        id: &str,
        target_id: Option<&str>,
        position: MovePosition,
        expect_parent: Option<Option<&str>>,
        expect_order: Option<i64>,
        updated_ms: i64,
    ) -> Result<Vec<Session>> {
        use std::collections::{HashMap, HashSet};
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        let rows: Vec<Session> = {
            let mut stmt = tx.prepare(&format!("SELECT {SESSION_COLS} FROM sessions"))?;
            let mapped = stmt.query_map([], session_from_row)?;
            mapped.collect::<rusqlite::Result<Vec<_>>>()?
        };
        let by_id: HashMap<&str, &Session> =
            rows.iter().map(|s| (s.id.as_str(), s)).collect();
        let invalid = |msg: String| Error::Invalid(msg);
        let dragged = by_id
            .get(id)
            .ok_or_else(|| invalid("要拖动的对话不存在，刷新列表后再试".into()))?;
        // 规范化 parent：指向不存在的对话/自己 = 顶层（左栏同口径）
        let norm_parent = |s: &Session| -> Option<String> {
            match &s.parent {
                Some(p) if p != &s.id && by_id.contains_key(p.as_str()) => Some(p.clone()),
                _ => None,
            }
        };
        // depth：沿 parent 链上数，环/断链截断（与前端 sessionTree 同口径）
        let depth_of = |start: &Session| -> usize {
            let mut depth = 0usize;
            let mut seen: HashSet<&str> = HashSet::from([start.id.as_str()]);
            let mut cur = norm_parent(start);
            while let Some(pid) = cur {
                if !seen.insert(by_id[pid.as_str()].id.as_str()) {
                    break;
                }
                depth += 1;
                cur = norm_parent(by_id[pid.as_str()]);
            }
            depth
        };
        // target 是否在 dragged 子树内（含自己）：沿 target 祖先链找 dragged
        let in_subtree = |target: &Session| -> bool {
            let mut seen: HashSet<&str> = HashSet::new();
            let mut cur: Option<&Session> = Some(target);
            while let Some(s) = cur {
                if s.id == id {
                    return true;
                }
                if !seen.insert(s.id.as_str()) {
                    return false;
                }
                cur = norm_parent(s).map(|p| by_id[p.as_str()]);
            }
            false
        };
        let drag_depth = depth_of(dragged);
        let old_parent = norm_parent(dragged);
        // 同级组（同一规范化 parent）按展示口径排序的 id 列表
        let group_ids = |parent: &Option<String>| -> Vec<String> {
            let mut group: Vec<&Session> = rows
                .iter()
                .filter(|s| &norm_parent(s) == parent)
                .collect();
            group.sort_by(|a, b| {
                b.pinned
                    .cmp(&a.pinned)
                    .then(a.sort_order.cmp(&b.sort_order))
                    .then(b.updated.cmp(&a.updated))
                    .then(a.id.cmp(&b.id))
            });
            group.iter().map(|s| s.id.clone()).collect()
        };

        // ---- 按落点算新 parent 与插入位置（先全校验、后写库） ----
        let (new_parent, anchor): (Option<String>, Option<(String, bool)>) = match position {
            MovePosition::Before | MovePosition::After | MovePosition::Child => {
                let target = target_id
                    .and_then(|t| by_id.get(t).copied())
                    .ok_or_else(|| {
                        invalid("落点对话不存在，刷新列表后再拖".into())
                    })?;
                if target.id == id {
                    return Err(invalid("不能拖到自己身上".into()));
                }
                if in_subtree(target) {
                    return Err(invalid(
                        "不能拖到自己的子对话下面，会把层级拖成环".into(),
                    ));
                }
                if position == MovePosition::Child
                    && old_parent.as_deref() == Some(target.id.as_str())
                {
                    return Err(invalid("已经是它的子对话了".into()));
                }
                let target_depth = depth_of(target);
                if target_depth != drag_depth {
                    return Err(invalid(format!(
                        "只能在同一级别之间拖动：这个对话在第 {} 层，落点在第 {} 层；\
                         上/下沿排序、中间成子对话都只对同级对话开放",
                        drag_depth + 1,
                        target_depth + 1
                    )));
                }
                match position {
                    MovePosition::Child => {
                        (Some(target.id.clone()), None) // 子组末尾
                    }
                    MovePosition::Before => {
                        (norm_parent(target), Some((target.id.clone(), false)))
                    }
                    _ => (norm_parent(target), Some((target.id.clone(), true))),
                }
            }
            MovePosition::Root => {
                if drag_depth >= 2 {
                    return Err(invalid(
                        "深层子对话不能直接升到顶层，会乱层；先拖到「升一级」逐级上移"
                            .into(),
                    ));
                }
                (None, None) // 顶层末尾；一级子对话即升一级到顶层
            }
            MovePosition::Up => {
                if drag_depth == 0 {
                    return Err(invalid("已经是顶层对话了，不能再升".into()));
                }
                // 挂到祖父下、排在原父对话之后（一级子对话即升顶层）
                let parent_id = old_parent.clone().unwrap_or_default();
                let grand = by_id
                    .get(parent_id.as_str())
                    .and_then(|p| norm_parent(p));
                (grand, Some((parent_id, true)))
            }
        };

        // ---- 组装新顺序：旧组摘除、新组插入，两组重编号 ----
        let mut new_group: Vec<String> = group_ids(&new_parent)
            .into_iter()
            .filter(|x| x != id)
            .collect();
        let insert_at = match &anchor {
            None => new_group.len(),
            Some((anchor_id, after)) => {
                let pos = new_group.iter().position(|x| x == anchor_id);
                match pos {
                    Some(p) => p + usize::from(*after),
                    // 锚点不在新组（Up 时原父不在祖父组只会是环/断链
                    // 残局）：退到组末尾，不丢对话
                    None => new_group.len(),
                }
            }
        };
        new_group.insert(insert_at, id.to_string());
        if let Some(expect) = expect_parent {
            if expect.map(|s| s.to_string()) != new_parent {
                return Err(invalid(
                    "对话层级刚被改动过，刷新列表后重新拖一次".into(),
                ));
            }
        }
        if let Some(expect) = expect_order {
            if expect != insert_at as i64 {
                return Err(invalid(
                    "对话顺序刚被改动过，刷新列表后重新拖一次".into(),
                ));
            }
        }
        let old_group: Vec<String> = if old_parent == new_parent {
            Vec::new() // 同组只编号一次
        } else {
            group_ids(&old_parent)
                .into_iter()
                .filter(|x| x != id)
                .collect()
        };
        tx.execute(
            "UPDATE sessions SET parent=?1, updated=?2 WHERE id=?3",
            params![new_parent, updated_ms, id],
        )?;
        for group in [&old_group, &new_group] {
            for (i, sid) in group.iter().enumerate() {
                tx.execute(
                    "UPDATE sessions SET sort_order=?1 WHERE id=?2",
                    params![i as i64, sid],
                )?;
            }
        }
        let out: Vec<Session> = {
            let mut stmt = tx.prepare(&format!(
                "SELECT {SESSION_COLS} FROM sessions \
                 ORDER BY pinned DESC, COALESCE(sort_order,0) ASC, updated DESC, id ASC"
            ))?;
            let mapped = stmt.query_map([], session_from_row)?;
            mapped.collect::<rusqlite::Result<Vec<_>>>()?
        };
        tx.commit()?;
        Ok(out)
    }

    /// 只刷新 updated（发消息时 sidecar 的连带更新）。
    pub fn touch_session(&self, id: &str, updated_ms: i64) -> Result<bool> {
        let n = self.lock().execute(
            "UPDATE sessions SET updated=?1 WHERE id=?2",
            params![updated_ms, id],
        )?;
        Ok(n > 0)
    }

    /// 删除会话并级联删其消息与记忆节点（sidecar
    /// `DELETE /api/sessions/:id`，单事务；子会话的 parent 不处理，
    /// 与 sidecar 一致）。
    pub fn delete_session(&self, id: &str) -> Result<SessionDeleteCounts> {
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        let messages = tx.execute("DELETE FROM messages WHERE session_id=?1", params![id])?;
        let nodes = tx.execute("DELETE FROM nodes WHERE session_id=?1", params![id])?;
        let session = tx.execute("DELETE FROM sessions WHERE id=?1", params![id])? > 0;
        tx.commit()?;
        Ok(SessionDeleteCounts {
            messages,
            nodes,
            session,
        })
    }
}

// ---------- messages ----------

impl Store {
    /// 插入一条消息，返回自增 id（不连带刷新会话 updated；
    /// 状态同步/批量导入用，created 由调用方给）。
    pub fn insert_message(&self, m: &Message) -> Result<i64> {
        let conn = self.lock();
        conn.execute(
            "INSERT INTO messages(session_id,role,text,meta,created) VALUES(?1,?2,?3,?4,?5)",
            params![m.session_id, m.role, m.text, m.meta, m.created],
        )?;
        Ok(conn.last_insert_rowid())
    }

    /// 追加消息并刷新会话 updated（sidecar
    /// `POST /api/sessions/:id/messages`，单事务，同一时间戳）。
    pub fn append_message(
        &self,
        session_id: &str,
        role: &str,
        text: &str,
        meta: &str,
        now_ms: i64,
    ) -> Result<i64> {
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        tx.execute(
            "INSERT INTO messages(session_id,role,text,meta,created) VALUES(?1,?2,?3,?4,?5)",
            params![session_id, role, text, meta, now_ms],
        )?;
        let id = tx.last_insert_rowid();
        tx.execute(
            "UPDATE sessions SET updated=?1 WHERE id=?2",
            params![now_ms, session_id],
        )?;
        tx.commit()?;
        Ok(id)
    }

    /// 会话消息按插入序（sidecar `GET /api/sessions/:id/messages`；
    /// 这里多带 id/session_id 两列，上层按需取用）。
    pub fn list_messages(&self, session_id: &str) -> Result<Vec<Message>> {
        query_all(
            &self.lock(),
            &format!("SELECT {MESSAGE_COLS} FROM messages WHERE session_id=?1 ORDER BY id"),
            params![session_id],
            message_from_row,
        )
    }

    /// 回退会话消息：只保留按插入序的前 `keep` 条，其余删除，
    /// 并刷新会话 updated（sidecar DELETE messages?keep= 口径）。
    /// 返回 (删除条数, 剩余条数)。
    pub fn truncate_messages(
        &self,
        session_id: &str,
        keep: usize,
        updated_ms: i64,
    ) -> Result<(usize, usize)> {
        let conn = self.lock();
        let ids: Vec<i64> = query_all(
            &conn,
            "SELECT id FROM messages WHERE session_id=?1 ORDER BY id",
            params![session_id],
            |row| row.get(0),
        )?;
        let total = ids.len();
        let mut removed = 0usize;
        for id in ids.iter().skip(keep) {
            removed += conn.execute("DELETE FROM messages WHERE id=?1", params![id])?;
        }
        conn.execute(
            "UPDATE sessions SET updated=?1 WHERE id=?2",
            params![updated_ms, session_id],
        )?;
        Ok((removed, total - removed))
    }

    /// 改单条消息文本（消息 patch op）：按插入序下标定位，
    /// `expected_created` 给定时校验落库时间防下标漂移改错条
    /// （回退重发后 created 不同）。只改 text，role/meta/
    /// created 原样保留；刷新会话 updated。返回改前行，
    /// 下标越界/created 不符返回 None（不改）。
    pub fn patch_message(
        &self,
        session_id: &str,
        index: usize,
        expected_created: Option<i64>,
        text: &str,
        updated_ms: i64,
    ) -> Result<Option<Message>> {
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        let old: Option<Message> = tx
            .query_row(
                &format!(
                    "SELECT {MESSAGE_COLS} FROM messages WHERE session_id=?1 ORDER BY id LIMIT 1 OFFSET ?2"
                ),
                params![session_id, index as i64],
                message_from_row,
            )
            .optional()?;
        let Some(old) = old else { return Ok(None) };
        if let Some(c) = expected_created {
            if c != 0 && c != old.created {
                return Ok(None);
            }
        }
        tx.execute(
            "UPDATE messages SET text=?1 WHERE id=?2",
            params![text, old.id],
        )?;
        tx.execute(
            "UPDATE sessions SET updated=?1 WHERE id=?2",
            params![updated_ms, session_id],
        )?;
        tx.commit()?;
        Ok(Some(old))
    }

    /// 删除会话全部消息，返回删除条数（状态同步重灌前清理）。
    pub fn delete_messages_of_session(&self, session_id: &str) -> Result<usize> {
        Ok(self.lock().execute(
            "DELETE FROM messages WHERE session_id=?1",
            params![session_id],
        )?)
    }
}

// ---------- nodes ----------

/// 状态同步的节点 upsert（冲突时全字段更新，含 created），
/// 事务内复用。
fn upsert_node_conn(conn: &Connection, n: &Node) -> Result<()> {
    conn.execute(
        "INSERT INTO nodes(id,session_id,title,body,kind,tags,sem_keys,score,layer,parent,created)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)
         ON CONFLICT(id) DO UPDATE SET session_id=excluded.session_id,
         title=excluded.title,body=excluded.body,kind=excluded.kind,tags=excluded.tags,
         sem_keys=excluded.sem_keys,score=excluded.score,layer=excluded.layer,
         parent=excluded.parent,created=excluded.created",
        params![
            n.id,
            n.session_id,
            n.title,
            n.body,
            n.kind,
            n.tags,
            n.sem_keys,
            n.score,
            n.layer,
            n.parent,
            n.created
        ],
    )?;
    Ok(())
}

impl Store {
    /// 插入新节点（记忆提炼 extractNodes 用；id 冲突报错，不静默覆盖）。
    pub fn insert_node(&self, n: &Node) -> Result<()> {
        self.lock().execute(
            "INSERT INTO nodes(id,session_id,title,body,kind,tags,sem_keys,score,layer,parent,created)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",
            params![
                n.id,
                n.session_id,
                n.title,
                n.body,
                n.kind,
                n.tags,
                n.sem_keys,
                n.score,
                n.layer,
                n.parent,
                n.created
            ],
        )?;
        Ok(())
    }

    /// upsert 节点（前端状态同步语义：冲突时全字段更新，含 created）。
    pub fn upsert_node(&self, n: &Node) -> Result<()> {
        upsert_node_conn(&self.lock(), n)
    }

    pub fn get_node(&self, id: &str) -> Result<Option<Node>> {
        query_one(
            &self.lock(),
            &format!("SELECT {NODE_COLS} FROM nodes WHERE id=?1"),
            params![id],
            node_from_row,
        )
    }

    /// 某会话节点按创建时间升序（sidecar `GET /api/memory/nodes?sessionId=`）。
    pub fn list_nodes_by_session(&self, session_id: &str) -> Result<Vec<Node>> {
        query_all(
            &self.lock(),
            &format!("SELECT {NODE_COLS} FROM nodes WHERE session_id=?1 ORDER BY created"),
            params![session_id],
            node_from_row,
        )
    }

    /// 作用域内最近节点：先按会话过滤再截断。检索语料若先取全库
    /// 最近 4000 再按作用域筛，别会话的新节点会把本会话的旧记忆
    /// 挤出语料（漏召回，审计确认）；上限只应作用于作用域内部。
    /// session_ids 为空返回空（不退回全局）。
    pub fn list_nodes_for_sessions(&self, session_ids: &[String], limit: i64) -> Result<Vec<Node>> {
        if session_ids.is_empty() {
            return Ok(Vec::new());
        }
        let placeholders = vec!["?"; session_ids.len()].join(",");
        let sql = format!(
            "SELECT {NODE_COLS} FROM nodes WHERE session_id IN ({placeholders})
             ORDER BY created DESC LIMIT ?"
        );
        let mut params: Vec<rusqlite::types::Value> = session_ids
            .iter()
            .map(|s| rusqlite::types::Value::Text(s.clone()))
            .collect();
        params.push(rusqlite::types::Value::Integer(limit));
        query_all(
            &self.lock(),
            &sql,
            rusqlite::params_from_iter(params.iter()),
            node_from_row,
        )
    }

    /// 全库最近节点（sidecar 节点列表默认 LIMIT 500、语料索引 LIMIT 4000；
    /// limit 负数表示不限，与 SQLite 语义一致）。
    pub fn list_nodes_recent(&self, limit: i64) -> Result<Vec<Node>> {
        query_all(
            &self.lock(),
            &format!("SELECT {NODE_COLS} FROM nodes ORDER BY created DESC LIMIT ?1"),
            params![limit],
            node_from_row,
        )
    }

    /// 全库节点旧→新（SLC 降级回收 rebalance 的取数序）。
    pub fn list_nodes_oldest_first(&self) -> Result<Vec<Node>> {
        query_all(
            &self.lock(),
            &format!("SELECT {NODE_COLS} FROM nodes ORDER BY created ASC, rowid ASC"),
            params![],
            node_from_row,
        )
    }

    /// 会话最新节点（提炼时挂链式 parent、语义修改默认目标）。
    pub fn latest_node(&self, session_id: &str) -> Result<Option<Node>> {
        query_one(
            &self.lock(),
            &format!(
                "SELECT {NODE_COLS} FROM nodes WHERE session_id=?1
                 ORDER BY created DESC, rowid DESC LIMIT 1"
            ),
            params![session_id],
            node_from_row,
        )
    }

    /// 会话节点按新近排名的 (id, layer)（提炼后 SLC 重新分层用，
    /// 排名口径与 [`crate::layer_for_rank`] 配套）。
    pub fn ranked_node_layers(&self, session_id: &str) -> Result<Vec<(String, String)>> {
        query_all(
            &self.lock(),
            "SELECT id, COALESCE(layer,'L1') FROM nodes WHERE session_id=?1
             ORDER BY created DESC, rowid DESC",
            params![session_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
    }

    /// 更新节点可编辑字段（sidecar `PATCH /api/memory/nodes/:id` 的落库
    /// 部分：title/body/kind/tags/sem_keys/score/layer/parent；
    /// session_id/created 不动）。记错本记录归上层在改前做。
    pub fn update_node(&self, n: &Node) -> Result<bool> {
        let count = self.lock().execute(
            "UPDATE nodes SET title=?1,body=?2,kind=?3,tags=?4,sem_keys=?5,score=?6,layer=?7,parent=?8
             WHERE id=?9",
            params![
                n.title, n.body, n.kind, n.tags, n.sem_keys, n.score, n.layer, n.parent, n.id
            ],
        )?;
        Ok(count > 0)
    }

    /// 语义修改落库（title/body/kind/tags/score，sidecar semantic-edit）。
    pub fn update_node_content(
        &self,
        id: &str,
        title: &str,
        body: &str,
        kind: &str,
        tags: &str,
        score: i64,
    ) -> Result<bool> {
        let count = self.lock().execute(
            "UPDATE nodes SET title=?1,body=?2,kind=?3,tags=?4,score=?5 WHERE id=?6",
            params![title, body, kind, tags, score, id],
        )?;
        Ok(count > 0)
    }

    /// 只改正文（记错本纠正同步节点时用）。
    pub fn update_node_body(&self, id: &str, body: &str) -> Result<bool> {
        let count = self
            .lock()
            .execute("UPDATE nodes SET body=?1 WHERE id=?2", params![body, id])?;
        Ok(count > 0)
    }

    /// 只改层级（SLC 分层/降级回收用）。
    pub fn update_node_layer(&self, id: &str, layer: Layer) -> Result<bool> {
        let count = self.lock().execute(
            "UPDATE nodes SET layer=?1 WHERE id=?2",
            params![layer.as_str(), id],
        )?;
        Ok(count > 0)
    }

    /// 批量改层级（单事务；提炼后重分层、SLC rebalance 批量落库）。
    /// 返回实际更新行数。
    pub fn set_node_layers(&self, layers: &[(String, Layer)]) -> Result<usize> {
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        let mut total = 0;
        {
            let mut stmt = tx.prepare("UPDATE nodes SET layer=?1 WHERE id=?2")?;
            for (id, layer) in layers {
                total += stmt.execute(params![layer.as_str(), id])?;
            }
        }
        tx.commit()?;
        Ok(total)
    }

    /// 删除节点，子节点 parent 置空不断链（sidecar
    /// `DELETE /api/memory/nodes/:id`，单事务）。
    pub fn delete_node(&self, id: &str) -> Result<bool> {
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        let gone = tx.execute("DELETE FROM nodes WHERE id=?1", params![id])? > 0;
        tx.execute("UPDATE nodes SET parent=NULL WHERE parent=?1", params![id])?;
        tx.commit()?;
        Ok(gone)
    }

    /// 全库节点转记忆引擎节点（SLC 计划输入；score i64→f64，
    /// 其余字段原样，层级字符串不预清洗——未知层级由计划层
    /// 按 L3 计占用并在落库时纠正）。
    fn memory_nodes(&self) -> Result<Vec<memchain_memory::Node>> {
        Ok(self
            .list_nodes_oldest_first()?
            .into_iter()
            .map(|n| memchain_memory::Node {
                id: n.id,
                session_id: n.session_id,
                title: n.title,
                body: n.body,
                kind: n.kind,
                tags: n.tags,
                sem_keys: n.sem_keys,
                score: n.score as f64,
                layer: n.layer,
                parent: n.parent,
                created: n.created,
            })
            .collect())
    }

    /// 提炼后全库预算感知重分层（1M 全库口径，替代旧同会话
    /// 固定数量 rank<4/12）：计划真值在 memchain-memory
    /// `plan_budget_layers`，本层全库取数、只把变化行整批
    /// 单事务落库。幂等：无变化时零写库。
    pub fn apply_slc_budget_layers(
        &self,
        config: &memchain_memory::SlcBudgetConfig,
    ) -> Result<memchain_memory::SlcLayerPlan> {
        let nodes = self.memory_nodes()?;
        let plan = memchain_memory::plan_budget_layers(&nodes, config);
        let changes: Vec<(String, Layer)> = plan
            .assignments
            .iter()
            .filter(|a| a.from != Some(a.to))
            .map(|a| (a.id.clone(), Layer::from(a.to)))
            .collect();
        if !changes.is_empty() {
            self.set_node_layers(&changes)?;
        }
        Ok(plan)
    }

    /// SLC 超预算降级回收（rebalance 本体）：三相位计划真值在
    /// memchain-memory `plan_slc_demotion`（清 RAG→TAG L1 压
    /// L2→原 L2 压 L3，降到目标水位即停、永不删节点），本层
    /// 全库取数并整批落库。未超预算零动作零写库。
    pub fn rebalance_slc(
        &self,
        config: &memchain_memory::SlcBudgetConfig,
    ) -> Result<memchain_memory::SlcDemotionPlan> {
        let nodes = self.memory_nodes()?;
        let plan = memchain_memory::plan_slc_demotion(&nodes, config);
        if !plan.actions.is_empty() {
            let layers: Vec<(String, Layer)> = plan
                .actions
                .iter()
                .map(|a| (a.id.clone(), Layer::from(a.to)))
                .collect();
            self.set_node_layers(&layers)?;
        }
        Ok(plan)
    }

    /// SLC 压力评估（自动触发 rebalance 判据）：全库占用对
    /// 预算的利用率与是否超压，`/api/memory/slc` 与提炼后
    /// 自检共用同一口径。
    pub fn slc_pressure(
        &self,
        budget_tokens: u64,
    ) -> Result<memchain_memory::SlcPressure> {
        let nodes = self.memory_nodes()?;
        Ok(memchain_memory::assess_slc_pressure(&nodes, budget_tokens))
    }

    /// SLC 分层统计（sidecar `/api/memory/slc` 的 layers 取数；
    /// 历史 NULL layer 按 L1 计，与节点读取口径一致）。
    pub fn layer_stats(&self) -> Result<Vec<LayerStat>> {
        query_all(
            &self.lock(),
            "SELECT COALESCE(layer,'L1'), COUNT(*), COALESCE(SUM(LENGTH(body)),0)
             FROM nodes GROUP BY COALESCE(layer,'L1')",
            params![],
            |row| {
                Ok(LayerStat {
                    layer: row.get(0)?,
                    count: row.get(1)?,
                    bytes: row.get(2)?,
                })
            },
        )
    }
}

// ---------- providers / plugins / kv ----------

impl Store {
    /// upsert 提供商（sidecar `POST /api/providers`：冲突时全字段更新）。
    /// name/base_url/key_tail 的回退逻辑（旧值保留、尾号生成）归上层，
    /// 本层按传入行原样落库。
    pub fn upsert_provider(&self, p: &Provider) -> Result<()> {
        self.lock().execute(
            "INSERT INTO providers(id,name,base_url,models,key_tail,custom,updated)
             VALUES(?1,?2,?3,?4,?5,?6,?7)
             ON CONFLICT(id) DO UPDATE SET name=excluded.name,base_url=excluded.base_url,
             models=excluded.models,key_tail=excluded.key_tail,custom=excluded.custom,
             updated=excluded.updated",
            params![
                p.id,
                p.name,
                p.base_url,
                p.models,
                p.key_tail,
                bool_int(p.custom),
                p.updated
            ],
        )?;
        Ok(())
    }

    pub fn get_provider(&self, id: &str) -> Result<Option<Provider>> {
        query_one(
            &self.lock(),
            &format!("SELECT {PROVIDER_COLS} FROM providers WHERE id=?1"),
            params![id],
            provider_from_row,
        )
    }

    /// 全部提供商（sidecar `GET /api/providers`；这里多带 updated）。
    pub fn list_providers(&self) -> Result<Vec<Provider>> {
        query_all(
            &self.lock(),
            &format!("SELECT {PROVIDER_COLS} FROM providers"),
            params![],
            provider_from_row,
        )
    }

    /// 删除提供商行（凭据文件里的密钥删除归上层，与 sidecar 一致）。
    pub fn delete_provider(&self, id: &str) -> Result<bool> {
        let n = self
            .lock()
            .execute("DELETE FROM providers WHERE id=?1", params![id])?;
        Ok(n > 0)
    }

    /// 安装/更新插件（sidecar `POST /api/plugins`：冲突时更新
    /// version/manifest/category，source/install_dir 非空才覆盖
    /// （空来源重装不抹可回溯的旧来源），enabled/installed_at/
    /// scope 保留原值——重装不会把用户禁用的插件悄悄启用，
    /// 也不会重置作用域）。
    pub fn upsert_plugin(&self, p: &Plugin) -> Result<()> {
        self.lock().execute(
            "INSERT INTO plugins(name,version,manifest,enabled,installed_at,category,source,scope,install_dir)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)
             ON CONFLICT(name) DO UPDATE SET version=excluded.version,manifest=excluded.manifest,
             category=excluded.category,
             source=CASE WHEN excluded.source='' THEN plugins.source ELSE excluded.source END,
             install_dir=CASE WHEN excluded.install_dir='' THEN plugins.install_dir ELSE excluded.install_dir END",
            params![
                p.name,
                p.version,
                p.manifest,
                bool_int(p.enabled),
                p.installed_at,
                p.category,
                p.source,
                p.scope,
                p.install_dir
            ],
        )?;
        Ok(())
    }

    pub fn get_plugin(&self, name: &str) -> Result<Option<Plugin>> {
        query_one(
            &self.lock(),
            &format!("SELECT {PLUGIN_COLS} FROM plugins WHERE name=?1"),
            params![name],
            plugin_from_row,
        )
    }

    /// 全部插件（sidecar `GET /api/plugins`；这里多带 manifest）。
    pub fn list_plugins(&self) -> Result<Vec<Plugin>> {
        query_all(
            &self.lock(),
            &format!("SELECT {PLUGIN_COLS} FROM plugins"),
            params![],
            plugin_from_row,
        )
    }

    /// 按分类/来源筛选插件（None 或空串 = 不限该项）。
    pub fn list_plugins_filtered(
        &self,
        category: Option<&str>,
        source: Option<&str>,
    ) -> Result<Vec<Plugin>> {
        let cat = category.map(str::trim).filter(|c| !c.is_empty());
        let src = source.map(str::trim).filter(|c| !c.is_empty());
        query_all(
            &self.lock(),
            &format!(
                "SELECT {PLUGIN_COLS} FROM plugins
                 WHERE (?1 IS NULL OR COALESCE(category,'')=?1)
                   AND (?2 IS NULL OR COALESCE(source,'')=?2)"
            ),
            params![cat, src],
            plugin_from_row,
        )
    }

    /// 设置作用域白名单（JSON 数组文本；空串 = 全部对话）。
    /// 只缩不扩的判定归插件层（memchain-plugin Scope::narrow），
    /// 本层原样落库。
    pub fn set_plugin_scope(&self, name: &str, scope: &str) -> Result<bool> {
        let n = self.lock().execute(
            "UPDATE plugins SET scope=?1 WHERE name=?2",
            params![scope, name],
        )?;
        Ok(n > 0)
    }

    pub fn set_plugin_enabled(&self, name: &str, enabled: bool) -> Result<bool> {
        let n = self.lock().execute(
            "UPDATE plugins SET enabled=?1 WHERE name=?2",
            params![bool_int(enabled), name],
        )?;
        Ok(n > 0)
    }

    pub fn delete_plugin(&self, name: &str) -> Result<bool> {
        let n = self
            .lock()
            .execute("DELETE FROM plugins WHERE name=?1", params![name])?;
        Ok(n > 0)
    }

    /// kv 读取（sidecar kvGet；不存在或值为 NULL 都返回 None）。
    pub fn kv_get(&self, key: &str) -> Result<Option<String>> {
        let conn = self.lock();
        let value: Option<Option<String>> =
            query_one(&conn, "SELECT v FROM kv WHERE k=?1", params![key], |row| {
                row.get(0)
            })?;
        Ok(value.flatten())
    }

    /// kv 写入（sidecar kvSet，upsert）。
    pub fn kv_set(&self, key: &str, value: &str) -> Result<()> {
        self.lock().execute(
            "INSERT INTO kv(k,v) VALUES(?1,?2) ON CONFLICT(k) DO UPDATE SET v=excluded.v",
            params![key, value],
        )?;
        Ok(())
    }

    pub fn kv_delete(&self, key: &str) -> Result<bool> {
        let n = self
            .lock()
            .execute("DELETE FROM kv WHERE k=?1", params![key])?;
        Ok(n > 0)
    }
}

// ---------- mistakes / accounts ----------

impl Store {
    /// 直接插入记错（id 冲突报错）。常规写入请用
    /// [`Store::record_mistake`]，带 sidecar 的去重语义。
    pub fn insert_mistake(&self, m: &Mistake) -> Result<()> {
        self.lock().execute(
            "INSERT INTO mistakes(id,node_id,session_id,wrong,correct,source,created)
             VALUES(?1,?2,?3,?4,?5,?6,?7)",
            params![
                m.id,
                m.node_id,
                m.session_id,
                m.wrong,
                m.correct,
                m.source,
                m.created
            ],
        )?;
        Ok(())
    }

    /// 记录记错并去重（sidecar recordMistake 的落库部分：同 node_id
    /// （含 NULL）+ wrong + correct 已存在则不重复记，返回 false）。
    /// wrong 为空/与 correct 等价的拦截、id 生成归上层。
    pub fn record_mistake(&self, m: &Mistake) -> Result<bool> {
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        let dup: Option<String> = query_one(
            &tx,
            "SELECT id FROM mistakes WHERE node_id IS ?1 AND wrong=?2 AND correct=?3",
            params![m.node_id, m.wrong, m.correct],
            |row| row.get(0),
        )?;
        if dup.is_some() {
            return Ok(false);
        }
        tx.execute(
            "INSERT INTO mistakes(id,node_id,session_id,wrong,correct,source,created)
             VALUES(?1,?2,?3,?4,?5,?6,?7)",
            params![
                m.id,
                m.node_id,
                m.session_id,
                m.wrong,
                m.correct,
                m.source,
                m.created
            ],
        )?;
        tx.commit()?;
        Ok(true)
    }

    pub fn get_mistake(&self, id: &str) -> Result<Option<Mistake>> {
        query_one(
            &self.lock(),
            &format!("SELECT {MISTAKE_COLS} FROM mistakes WHERE id=?1"),
            params![id],
            mistake_from_row,
        )
    }

    /// 记错本最近条目（sidecar listMistakes 默认 LIMIT 2000，
    /// 检索拦截与列表共用这份取数）。
    pub fn list_mistakes(&self, limit: i64) -> Result<Vec<Mistake>> {
        query_all(
            &self.lock(),
            &format!("SELECT {MISTAKE_COLS} FROM mistakes ORDER BY created DESC LIMIT ?1"),
            params![limit],
            mistake_from_row,
        )
    }

    /// 某会话可见的记错（本会话的 + 无会话归属的，sidecar
    /// `GET /api/memory/mistakes?sessionId=` 的过滤口径）。
    pub fn list_mistakes_for_session(&self, session_id: &str, limit: i64) -> Result<Vec<Mistake>> {
        query_all(
            &self.lock(),
            &format!(
                "SELECT {MISTAKE_COLS} FROM mistakes
                 WHERE session_id IS NULL OR session_id=?1
                 ORDER BY created DESC LIMIT ?2"
            ),
            params![session_id, limit],
            mistake_from_row,
        )
    }

    /// 作用域内记错（作用域会话的 + 无会话归属的）：先过滤再截断，
    /// 别会话的记错不许把本会话的纠正挤出 2000 名额（纠正失效）。
    /// session_ids 为空时只取无会话归属的。
    pub fn list_mistakes_for_sessions(
        &self,
        session_ids: &[String],
        limit: i64,
    ) -> Result<Vec<Mistake>> {
        if session_ids.is_empty() {
            return query_all(
                &self.lock(),
                &format!(
                    "SELECT {MISTAKE_COLS} FROM mistakes WHERE session_id IS NULL
                     ORDER BY created DESC LIMIT ?1"
                ),
                params![limit],
                mistake_from_row,
            );
        }
        let placeholders = vec!["?"; session_ids.len()].join(",");
        let sql = format!(
            "SELECT {MISTAKE_COLS} FROM mistakes
             WHERE session_id IS NULL OR session_id IN ({placeholders})
             ORDER BY created DESC LIMIT ?"
        );
        let mut params: Vec<rusqlite::types::Value> = session_ids
            .iter()
            .map(|s| rusqlite::types::Value::Text(s.clone()))
            .collect();
        params.push(rusqlite::types::Value::Integer(limit));
        query_all(
            &self.lock(),
            &sql,
            rusqlite::params_from_iter(params.iter()),
            mistake_from_row,
        )
    }

    /// 某节点的记错（idx_mistake_node 索引路径）。
    pub fn list_mistakes_by_node(&self, node_id: &str) -> Result<Vec<Mistake>> {
        query_all(
            &self.lock(),
            &format!("SELECT {MISTAKE_COLS} FROM mistakes WHERE node_id=?1 ORDER BY created DESC"),
            params![node_id],
            mistake_from_row,
        )
    }

    pub fn delete_mistake(&self, id: &str) -> Result<bool> {
        let n = self
            .lock()
            .execute("DELETE FROM mistakes WHERE id=?1", params![id])?;
        Ok(n > 0)
    }

    /// 新建账号（注册落库；邮箱已存在时约束冲突报错，上层据此回 409）。
    pub fn insert_account(&self, a: &Account) -> Result<()> {
        self.lock().execute(
            "INSERT INTO accounts(email,pass_hash,salt,created) VALUES(?1,?2,?3,?4)",
            params![a.email, a.pass_hash, a.salt, a.created],
        )?;
        Ok(())
    }

    pub fn get_account(&self, email: &str) -> Result<Option<Account>> {
        query_one(
            &self.lock(),
            &format!("SELECT {ACCOUNT_COLS} FROM accounts WHERE email=?1"),
            params![email],
            account_from_row,
        )
    }

    pub fn account_exists(&self, email: &str) -> Result<bool> {
        let conn = self.lock();
        Ok(query_one(
            &conn,
            "SELECT 1 FROM accounts WHERE email=?1",
            params![email],
            |row| row.get::<_, i64>(0),
        )?
        .is_some())
    }

    /// 更新密码哈希与盐（改密/重置用；sidecar 暂无此路由，存储层先备齐）。
    pub fn update_account_password(
        &self,
        email: &str,
        pass_hash: &str,
        salt: &str,
    ) -> Result<bool> {
        let n = self.lock().execute(
            "UPDATE accounts SET pass_hash=?1, salt=?2 WHERE email=?3",
            params![pass_hash, salt, email],
        )?;
        Ok(n > 0)
    }

    pub fn delete_account(&self, email: &str) -> Result<bool> {
        let n = self
            .lock()
            .execute("DELETE FROM accounts WHERE email=?1", params![email])?;
        Ok(n > 0)
    }
}

// ---------- 前端状态同步 ----------

impl Store {
    /// 前端状态拆表同步（sidecar `PUT /api/state` 的结构化落库部分，
    /// 单事务）：逐会话 upsert（冲突更新 title/parent/pinned/archived/
    /// goal/updated，work_path/sort_order 只在新建时写入——旧镜像
    /// 没带 sort_order 时不许把拖拽排好的同级顺序清零）、
    /// 消息整表替换、节点 upsert 且 session_id 以会话为准。
    /// kv 里的 frontend-state 原文由上层另行 kv_set。
    /// 消息 created 由调用方按 sidecar 口径给（会话 created + 序号）。
    pub fn sync_frontend_state(&self, states: &[SessionState]) -> Result<()> {
        let mut conn = self.lock();
        let tx = conn.transaction()?;
        for state in states {
            let s = &state.session;
            tx.execute(
                "INSERT INTO sessions(id,title,parent,pinned,archived,goal,work_path,created,updated,sort_order)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)
                 ON CONFLICT(id) DO UPDATE SET title=excluded.title,
                 parent=excluded.parent,pinned=excluded.pinned,archived=excluded.archived,
                 goal=excluded.goal,updated=excluded.updated",
                params![
                    s.id,
                    s.title,
                    s.parent,
                    bool_int(s.pinned),
                    bool_int(s.archived),
                    s.goal,
                    s.work_path,
                    s.created,
                    s.updated,
                    s.sort_order
                ],
            )?;
            tx.execute("DELETE FROM messages WHERE session_id=?1", params![s.id])?;
            for m in &state.messages {
                tx.execute(
                    "INSERT INTO messages(session_id,role,text,meta,created) VALUES(?1,?2,?3,?4,?5)",
                    params![s.id, m.role, m.text, m.meta, m.created],
                )?;
            }
            for n in &state.nodes {
                let mut node = n.clone();
                node.session_id = s.id.clone();
                upsert_node_conn(&tx, &node)?;
            }
        }
        tx.commit()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    /// 临时目录（Drop 时清理，含 -wal/-shm 与坏库改名件）。
    struct TempDir(PathBuf);
    impl TempDir {
        fn new(tag: &str) -> TempDir {
            let n = COUNTER.fetch_add(1, Ordering::SeqCst);
            let dir = std::env::temp_dir().join(format!(
                "memchain-storage-test-{}-{tag}-{n}",
                std::process::id()
            ));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            TempDir(dir)
        }
        fn db(&self) -> PathBuf {
            self.0.join("memchain.db")
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn session(id: &str, title: &str, created: i64, updated: i64) -> Session {
        Session {
            id: id.to_string(),
            title: title.to_string(),
            created,
            updated,
            ..Default::default()
        }
    }

    fn node(id: &str, session_id: &str, body: &str, created: i64) -> Node {
        Node {
            id: id.to_string(),
            session_id: session_id.to_string(),
            title: body.chars().take(10).collect(),
            body: body.to_string(),
            kind: "RAG 语义点".to_string(),
            created,
            ..Default::default()
        }
    }

    #[test]
    fn slc_budget_layers_rebalance_and_pressure_wired() {
        // 0.4.7 接线：提炼后全库 1M 预算分层（跨会话一起算，
        // 不再同会话固定数量）、幂等重跑零变更、超压三相位
        // 降级落库、压力评估同口径。
        let store = Store::open_in_memory().unwrap();
        for i in 0..30 {
            let sess = if i % 2 == 0 { "s1" } else { "s2" };
            let mut n = node(&format!("n{i}"), sess, &"字".repeat(400), 100 + i);
            n.layer = "L3".to_string();
            n.score = 60;
            if i % 3 == 0 {
                n.kind = "TAG 关键点".to_string();
            }
            store.insert_node(&n).unwrap();
        }
        let cfg = memchain_memory::SlcBudgetConfig::default();
        let plan = store.apply_slc_budget_layers(&cfg).unwrap();
        assert_eq!(plan.l1_count, 30, "1M 全库预算小节点全保 L1：{plan:?}");
        assert_eq!(plan.changed, 30);
        assert!(store
            .list_nodes_oldest_first()
            .unwrap()
            .iter()
            .all(|n| n.layer == "L1"));
        let again = store.apply_slc_budget_layers(&cfg).unwrap();
        assert_eq!(again.changed, 0, "幂等不翻层");
        let pressure = store.slc_pressure(1_000_000).unwrap();
        assert!(!pressure.should_rebalance);
        assert_eq!(pressure.tokens, plan.tokens_after);
        // 预算收紧到 3000：占用 12000 超压，降级到目标水位内
        let tight = memchain_memory::SlcBudgetConfig::with_budget(3_000);
        assert!(store.slc_pressure(3_000).unwrap().should_rebalance);
        let dem = store.rebalance_slc(&tight).unwrap();
        assert!(dem.satisfied && dem.reached_target, "{dem:?}");
        assert!(!dem.actions.is_empty());
        assert_eq!(dem.actions[0].phase, 1, "先清 RAG");
        let after = store.slc_pressure(3_000).unwrap();
        assert_eq!(after.tokens, dem.tokens_after);
        assert!(!after.should_rebalance);
        // 节点一条不少（只改形态层级）
        assert_eq!(store.list_nodes_oldest_first().unwrap().len(), 30);
    }

    #[test]
    fn open_file_db_creates_schema_pragmas_and_persists() {
        let dir = TempDir::new("open");
        let path = dir.0.join("nested/data/memchain.db"); // 父目录自动创建
        {
            let store = Store::open(&path).unwrap();
            assert!(store.recovered().is_none());
            assert_eq!(store.path(), Some(path.as_path()));
            assert!(store.missing_tables().unwrap().is_empty());
            assert!(store.integrity_ok().unwrap());
            let (journal, busy): (String, i64) = store
                .with_connection(|conn| {
                    Ok((
                        conn.query_row("PRAGMA journal_mode", params![], |r| r.get(0))?,
                        conn.query_row("PRAGMA busy_timeout", params![], |r| r.get(0))?,
                    ))
                })
                .unwrap();
            assert_eq!(journal, "wal");
            assert_eq!(busy, 5000);
            store.kv_set("app-version", "0.3.18").unwrap();
        }
        // 重开：数据还在，不触发恢复，建表幂等
        let store = Store::open(&path).unwrap();
        assert!(store.recovered().is_none());
        assert_eq!(
            store.kv_get("app-version").unwrap().as_deref(),
            Some("0.3.18")
        );
        assert_eq!(store.kv_get("不存在").unwrap(), None);
        assert!(store.kv_delete("app-version").unwrap());
        assert!(!store.kv_delete("app-version").unwrap());
    }

    #[test]
    fn sessions_messages_crud_and_sidecar_upsert_semantics() {
        let store = Store::open_in_memory().unwrap();
        let mut s1 = session("s1", "第一对话", 100, 100);
        s1.pinned = true;
        s1.goal = "目标A".to_string();
        store.upsert_session(&s1).unwrap();
        store
            .upsert_session(&session("s2", "第二对话", 200, 300))
            .unwrap();
        // 置顶优先，其次 updated 降序
        let listed = store.list_sessions().unwrap();
        assert_eq!(listed[0].id, "s1");
        assert_eq!(listed[1].id, "s2");

        // POST 语义：冲突只更新 title/parent/updated，pinned/goal 不被覆盖；
        // parent 传 None 保留旧值
        let mut s1b = session("s1", "改名", 999, 400);
        s1b.parent = Some("s2".to_string());
        store.upsert_session(&s1b).unwrap();
        let got = store.get_session("s1").unwrap().unwrap();
        assert_eq!(got.title, "改名");
        assert_eq!(got.parent.as_deref(), Some("s2"));
        assert!(got.pinned);
        assert_eq!(got.goal, "目标A");
        assert_eq!(got.created, 100);
        assert_eq!(got.updated, 400);
        let s1c = session("s1", "再改名", 100, 500);
        store.upsert_session(&s1c).unwrap();
        assert_eq!(
            store.get_session("s1").unwrap().unwrap().parent.as_deref(),
            Some("s2")
        );
        assert_eq!(
            store.session_title("s1").unwrap().as_deref(),
            Some("再改名")
        );
        assert_eq!(store.session_title("nope").unwrap(), None);
        assert!(store.session_exists("s2").unwrap());
        assert!(!store.session_exists("nope").unwrap());

        // PATCH：只改给定字段并刷新 updated；空 patch 不动 updated
        let patch = SessionPatch {
            pinned: Some(false),
            work_path: Some("D:/work".to_string()),
            ..Default::default()
        };
        assert!(store.patch_session("s1", &patch, 600).unwrap());
        let got = store.get_session("s1").unwrap().unwrap();
        assert!(!got.pinned);
        assert_eq!(got.work_path, "D:/work");
        assert_eq!(got.updated, 600);
        assert!(store
            .patch_session("s1", &SessionPatch::default(), 700)
            .unwrap());
        assert_eq!(store.get_session("s1").unwrap().unwrap().updated, 600);
        assert!(!store.patch_session("nope", &patch, 700).unwrap());

        // 消息：append 连带刷新会话 updated，list 按插入序
        let id1 = store
            .append_message("s1", "user", "你好世界这是一条消息", "", 1000)
            .unwrap();
        let id2 = store
            .append_message("s1", "assistant", "回复内容", "{\"x\":1}", 1001)
            .unwrap();
        assert!(id2 > id1);
        assert_eq!(store.get_session("s1").unwrap().unwrap().updated, 1001);
        let msgs = store.list_messages("s1").unwrap();
        assert_eq!(msgs.len(), 2);
        assert_eq!(msgs[0].text, "你好世界这是一条消息");
        assert_eq!(msgs[1].meta, "{\"x\":1}");
        // insert_message 不连带 touch
        store
            .insert_message(&Message {
                session_id: "s1".to_string(),
                role: "user".to_string(),
                text: "导入消息".to_string(),
                created: 900,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(store.get_session("s1").unwrap().unwrap().updated, 1001);
        assert_eq!(store.delete_messages_of_session("s1").unwrap(), 3);
        assert!(store.list_messages("s1").unwrap().is_empty());
    }

    #[test]
    fn move_session_same_level_rules_and_order_persist() {
        let store = Store::open_in_memory().unwrap();
        let add = |id: &str, parent: Option<&str>, updated: i64| {
            let mut s = session(id, id, updated, updated);
            s.parent = parent.map(|p| p.to_string());
            store.upsert_session(&s).unwrap();
        };
        // 顶层 a/b/c；a 下 a1/a2，b 下 b1；a1 下 a1x（深层）
        add("a", None, 300);
        add("b", None, 200);
        add("c", None, 100);
        add("a1", Some("a"), 300);
        add("a2", Some("a"), 200);
        add("b1", Some("b"), 100);
        add("a1x", Some("a1"), 100);
        let parent_of = |id: &str| store.get_session(id).unwrap().unwrap().parent;
        let order_of = |id: &str| store.get_session(id).unwrap().unwrap().sort_order;

        // 同级排序：c 拖到 a 前（顶层组重编号 c/a/b）
        store
            .move_session("c", Some("a"), MovePosition::Before, Some(None), Some(0), 400)
            .unwrap();
        assert_eq!((order_of("c"), order_of("a"), order_of("b")), (0, 1, 2));
        // 同级跨父：a2（a 下）拖到 b1 后 → 换到 b 下同级排序
        store
            .move_session(
                "a2",
                Some("b1"),
                MovePosition::After,
                Some(Some("b")),
                Some(1),
                401,
            )
            .unwrap();
        assert_eq!(parent_of("a2").as_deref(), Some("b"));
        assert_eq!((order_of("b1"), order_of("a2")), (0, 1));
        // 同级成子：b 拖到 c 中间 → b 成 c 的子对话（只降一级）
        store
            .move_session("b", Some("c"), MovePosition::Child, Some(Some("c")), Some(0), 402)
            .unwrap();
        assert_eq!(parent_of("b").as_deref(), Some("c"));
        // 异级拒：a（顶层）拖到 a1（现 b 下二级…a1 仍 a 下一级）中间
        let err = store
            .move_session("a", Some("a1"), MovePosition::Child, None, None, 403)
            .unwrap_err();
        assert!(matches!(err, Error::Invalid(_)), "{err}");
        assert_eq!(parent_of("a"), None, "拒绝后不留半截改动");
        // 防环/后代：c 拖到 b（c 的子）上/下沿也拒（先查后代）
        let err = store
            .move_session("c", Some("b"), MovePosition::After, None, None, 404)
            .unwrap_err();
        assert!(format!("{err}").contains("环"), "{err}");
        // 自己拒
        assert!(store
            .move_session("c", Some("c"), MovePosition::Child, None, None, 405)
            .is_err());
        // 深层直达顶层拒：a1x（三级）拖根区
        let err = store
            .move_session("a1x", None, MovePosition::Root, None, None, 406)
            .unwrap_err();
        assert!(format!("{err}").contains("逐级上移"), "{err}");
        assert_eq!(parent_of("a1x").as_deref(), Some("a1"));
        // 升一级：a1x 挂到祖父 a 下、排在 a1 之后
        store
            .move_session("a1x", None, MovePosition::Up, Some(Some("a")), Some(1), 407)
            .unwrap();
        assert_eq!(parent_of("a1x").as_deref(), Some("a"));
        assert_eq!((order_of("a1"), order_of("a1x")), (0, 1));
        // 一级子对话拖根区升顶层：a1 → 顶层末尾
        let rows = store
            .move_session("a1", None, MovePosition::Root, Some(None), None, 408)
            .unwrap();
        assert_eq!(parent_of("a1"), None);
        let roots: Vec<&str> = rows
            .iter()
            .filter(|s| s.parent.is_none())
            .map(|s| s.id.as_str())
            .collect();
        assert_eq!(roots.last().copied(), Some("a1"), "升顶层排末尾：{roots:?}");
        // 顶层再升一级拒；预期 parent/order 不符拒（并发守卫）
        assert!(store
            .move_session("a1", None, MovePosition::Up, None, None, 409)
            .is_err());
        let err = store
            .move_session("a", Some("c"), MovePosition::After, Some(Some("x")), None, 410)
            .unwrap_err();
        assert!(format!("{err}").contains("刷新"), "{err}");
        // sort_order 持久化：重开同库（内存库以 list 口径验证顺序）
        let listed = store.list_sessions().unwrap();
        let pos = |id: &str| listed.iter().position(|s| s.id == id).unwrap();
        assert!(pos("c") < pos("a"), "顶层拖拽顺序在 list 中生效");
    }

    #[test]
    fn nodes_crud_layers_and_delete_unlinks_children() {
        let store = Store::open_in_memory().unwrap();
        store.upsert_session(&session("s1", "对话", 1, 1)).unwrap();
        for i in 0..5 {
            let mut n = node(&format!("n{i}"), "s1", &format!("节点正文{i}"), 100 + i);
            if i > 0 {
                n.parent = Some(format!("n{}", i - 1));
            }
            store.insert_node(&n).unwrap();
        }
        // id 冲突插入报错，不静默覆盖
        assert!(store.insert_node(&node("n0", "s1", "重复", 200)).is_err());

        assert_eq!(store.list_nodes_by_session("s1").unwrap().len(), 5);
        assert_eq!(store.latest_node("s1").unwrap().unwrap().id, "n4");
        assert_eq!(store.list_nodes_recent(2).unwrap()[0].id, "n4");
        assert_eq!(store.list_nodes_oldest_first().unwrap()[0].id, "n0");
        let ranked = store.ranked_node_layers("s1").unwrap();
        assert_eq!(ranked[0].0, "n4");

        // 批量分层 + 统计
        let layers: Vec<(String, Layer)> = ranked
            .iter()
            .enumerate()
            .map(|(rank, (id, _))| (id.clone(), crate::layer_for_rank(rank)))
            .collect();
        assert_eq!(store.set_node_layers(&layers).unwrap(), 5);
        let stats = store.layer_stats().unwrap();
        let l1 = stats.iter().find(|s| s.layer == "L1").unwrap();
        assert_eq!(l1.count, 4);
        assert!(l1.bytes > 0);
        assert!(store.update_node_layer("n0", Layer::L3).unwrap());
        assert_eq!(store.get_node("n0").unwrap().unwrap().layer, "L3");
        assert!(!store.update_node_layer("nope", Layer::L1).unwrap());

        // 全字段编辑 / 内容编辑 / 正文编辑
        let mut edited = store.get_node("n1").unwrap().unwrap();
        edited.title = "新标题".to_string();
        edited.tags = "[\"决定\"]".to_string();
        edited.score = 88;
        assert!(store.update_node(&edited).unwrap());
        let got = store.get_node("n1").unwrap().unwrap();
        assert_eq!(got.title, "新标题");
        assert_eq!(got.score, 88);
        assert_eq!(got.created, 101); // created 不被编辑覆盖
        assert!(store
            .update_node_content("n1", "语义标题", "语义正文", "TAG 关键点", "[\"突破\"]", 90)
            .unwrap());
        assert!(store.update_node_body("n1", "纠正后正文").unwrap());
        assert_eq!(store.get_node("n1").unwrap().unwrap().body, "纠正后正文");

        // upsert 全字段更新（含 created）
        let mut up = node("n1", "s1", "同步正文", 555);
        up.layer = "L2".to_string();
        store.upsert_node(&up).unwrap();
        let got = store.get_node("n1").unwrap().unwrap();
        assert_eq!(got.body, "同步正文");
        assert_eq!(got.created, 555);
        assert_eq!(got.layer, "L2");

        // 删节点：子节点 parent 置空不断链
        assert!(store.delete_node("n2").unwrap());
        assert!(store.get_node("n2").unwrap().is_none());
        assert_eq!(store.get_node("n3").unwrap().unwrap().parent, None);
        assert!(!store.delete_node("n2").unwrap());
    }

    #[test]
    fn scoped_fetch_filters_before_limit() {
        // 检索语料/记错先按作用域过滤再截断：别会话的新数据再多，
        // 也挤不掉本会话的旧记忆与纠正（漏召回/纠正失效回归）。
        let store = Store::open_in_memory().unwrap();
        store
            .upsert_session(&session("mine", "我的", 1, 1))
            .unwrap();
        store
            .upsert_session(&session("other", "别家", 1, 1))
            .unwrap();
        store
            .insert_node(&node("old-mine", "mine", "青岚计划预算旧记忆", 100))
            .unwrap();
        for i in 0..10 {
            store
                .insert_node(&node(
                    &format!("other-{i}"),
                    "other",
                    "别会话新节点",
                    1000 + i,
                ))
                .unwrap();
        }
        let got = store
            .list_nodes_for_sessions(&["mine".to_string()], 3)
            .unwrap();
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].id, "old-mine");
        assert!(store.list_nodes_for_sessions(&[], 3).unwrap().is_empty());

        let mk = |id: &str, sid: Option<&str>, created: i64| Mistake {
            id: id.to_string(),
            node_id: None,
            session_id: sid.map(|s| s.to_string()),
            wrong: format!("错{id}"),
            correct: format!("对{id}"),
            source: "手动".to_string(),
            created,
        };
        store
            .insert_mistake(&mk("mk-mine", Some("mine"), 100))
            .unwrap();
        store.insert_mistake(&mk("mk-global", None, 90)).unwrap();
        for i in 0..10 {
            store
                .insert_mistake(&mk(&format!("mk-other-{i}"), Some("other"), 1000 + i))
                .unwrap();
        }
        let got = store
            .list_mistakes_for_sessions(&["mine".to_string()], 3)
            .unwrap();
        let ids: Vec<&str> = got.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, ["mk-mine", "mk-global"]);
    }

    #[test]
    fn providers_plugins_kv_mistakes_accounts() {
        let store = Store::open_in_memory().unwrap();
        // providers
        let p = Provider {
            id: "deepseek".to_string(),
            name: "DeepSeek".to_string(),
            base_url: "https://api.deepseek.com/v1".to_string(),
            models: "[\"deepseek-chat\"]".to_string(),
            key_tail: "…abcd".to_string(),
            custom: false,
            updated: 10,
        };
        store.upsert_provider(&p).unwrap();
        let mut p2 = p.clone();
        p2.models = "[\"deepseek-chat\",\"deepseek-reasoner\"]".to_string();
        p2.updated = 20;
        store.upsert_provider(&p2).unwrap();
        assert_eq!(store.list_providers().unwrap().len(), 1);
        assert_eq!(store.get_provider("deepseek").unwrap().unwrap().updated, 20);
        assert!(store.delete_provider("deepseek").unwrap());
        assert!(!store.delete_provider("deepseek").unwrap());

        // plugins：重装只更新 version/manifest，保留 enabled/installed_at
        let plug = Plugin {
            name: "demo".to_string(),
            version: "1.0.0".to_string(),
            manifest: "{\"name\":\"demo\"}".to_string(),
            enabled: true,
            installed_at: 100,
            category: "Tools".to_string(),
            source: "github:owner/repo#v1".to_string(),
            ..Default::default()
        };
        store.upsert_plugin(&plug).unwrap();
        assert!(store.set_plugin_enabled("demo", false).unwrap());
        let mut plug2 = plug.clone();
        plug2.source = String::new();
        plug2.version = "1.1.0".to_string();
        plug2.enabled = true;
        plug2.installed_at = 200;
        store.upsert_plugin(&plug2).unwrap();
        let got = store.get_plugin("demo").unwrap().unwrap();
        assert_eq!(got.version, "1.1.0");
        assert!(!got.enabled);
        assert_eq!(got.installed_at, 100);
        // category/source 落库；空来源重装（plug2.source 为空串
        // ——clone 自 plug 时改掉）不抹旧来源
        assert_eq!(got.category, "Tools");
        assert_eq!(got.source, "github:owner/repo#v1");
        assert_eq!(store.list_plugins().unwrap().len(), 1);
        assert_eq!(
            store
                .list_plugins_filtered(Some("Tools"), None)
                .unwrap()
                .len(),
            1
        );
        assert!(store
            .list_plugins_filtered(Some("Web"), None)
            .unwrap()
            .is_empty());
        assert_eq!(
            store
                .list_plugins_filtered(None, Some("github:owner/repo#v1"))
                .unwrap()
                .len(),
            1
        );
        // 作用域落库 + 重装不重置
        assert!(store.set_plugin_scope("demo", "[\"c1\"]").unwrap());
        store.upsert_plugin(&plug2).unwrap();
        assert_eq!(store.get_plugin("demo").unwrap().unwrap().scope, "[\"c1\"]");
        assert!(!store.set_plugin_scope("ghost", "").unwrap());
        assert!(store.delete_plugin("demo").unwrap());

        // mistakes：去重（含 node_id 为 NULL）、按会话/节点查询、删除
        let m = Mistake {
            id: "mk-1".to_string(),
            node_id: None,
            session_id: Some("s1".to_string()),
            wrong: "预算 2000 元".to_string(),
            correct: "预算 3000 元".to_string(),
            source: "用户否定".to_string(),
            created: 1000,
        };
        assert!(store.record_mistake(&m).unwrap());
        let mut dup = m.clone();
        dup.id = "mk-2".to_string();
        assert!(!store.record_mistake(&dup).unwrap()); // 同错同纠不重复记
        let mut m2 = m.clone();
        m2.id = "mk-3".to_string();
        m2.node_id = Some("n1".to_string());
        m2.session_id = None;
        m2.created = 2000;
        assert!(store.record_mistake(&m2).unwrap()); // node_id 不同是另一条
        assert_eq!(store.list_mistakes(2000).unwrap().len(), 2);
        assert_eq!(store.list_mistakes(2000).unwrap()[0].id, "mk-3"); // created 降序
                                                                      // 会话可见：本会话 + 无归属
        assert_eq!(
            store.list_mistakes_for_session("s1", 2000).unwrap().len(),
            2
        );
        assert_eq!(
            store.list_mistakes_for_session("sX", 2000).unwrap().len(),
            1
        );
        assert_eq!(store.list_mistakes_by_node("n1").unwrap().len(), 1);
        assert!(store.delete_mistake("mk-1").unwrap());
        assert!(store.get_mistake("mk-1").unwrap().is_none());

        // accounts
        let acc = Account {
            email: "a@example.com".to_string(),
            pass_hash: "hash1".to_string(),
            salt: "salt1".to_string(),
            created: 123,
        };
        store.insert_account(&acc).unwrap();
        assert!(store.insert_account(&acc).is_err()); // 重复注册冲突
        assert!(store.account_exists("a@example.com").unwrap());
        assert_eq!(store.get_account("a@example.com").unwrap().unwrap(), acc);
        assert!(store
            .update_account_password("a@example.com", "hash2", "salt2")
            .unwrap());
        assert_eq!(
            store
                .get_account("a@example.com")
                .unwrap()
                .unwrap()
                .pass_hash,
            "hash2"
        );
        assert!(store.delete_account("a@example.com").unwrap());
        assert!(!store.account_exists("a@example.com").unwrap());
    }

    #[test]
    fn patch_message_by_index_keeps_meta_created() {
        let store = Store::open_in_memory().unwrap();
        store.upsert_session(&session("s1", "对话", 100, 100)).unwrap();
        store.append_message("s1", "user", "问题原文", "", 110).unwrap();
        store
            .append_message("s1", "assistant", "旧回复说法", "{\"usage\":1}", 120)
            .unwrap();
        // created 不符（下标漂移）不改
        assert!(store
            .patch_message("s1", 1, Some(999), "新回复", 200)
            .unwrap()
            .is_none());
        assert_eq!(store.list_messages("s1").unwrap()[1].text, "旧回复说法");
        // 正常改：回改前行，meta/created/role 保留
        let old = store
            .patch_message("s1", 1, Some(120), "新回复说法", 210)
            .unwrap()
            .unwrap();
        assert_eq!(old.text, "旧回复说法");
        let msgs = store.list_messages("s1").unwrap();
        assert_eq!(msgs[1].text, "新回复说法");
        assert_eq!(msgs[1].meta, "{\"usage\":1}");
        assert_eq!(msgs[1].created, 120);
        assert_eq!(msgs[1].role, "assistant");
        // 越界不改
        assert!(store.patch_message("s1", 9, None, "x", 220).unwrap().is_none());
    }

    #[test]
    fn delete_session_cascades_and_state_sync_replaces() {
        let store = Store::open_in_memory().unwrap();
        store
            .upsert_session(&session("s1", "对话一", 100, 100))
            .unwrap();
        store
            .append_message("s1", "user", "消息一二三四五六七八", "", 110)
            .unwrap();
        store
            .insert_node(&node("n1", "s1", "节点正文", 120))
            .unwrap();
        store
            .upsert_session(&session("s2", "对话二", 200, 200))
            .unwrap();
        store
            .insert_node(&node("n2", "s2", "另一节点", 210))
            .unwrap();

        let counts = store.delete_session("s1").unwrap();
        assert_eq!(
            counts,
            SessionDeleteCounts {
                messages: 1,
                nodes: 1,
                session: true
            }
        );
        assert!(store.get_session("s1").unwrap().is_none());
        assert!(store.list_messages("s1").unwrap().is_empty());
        assert!(store.get_node("n2").unwrap().is_some()); // 别的会话不受影响

        // 状态同步：会话 upsert + 消息整表替换 + 节点 upsert（session 以会话为准）
        let mut s2 = session("s2", "同步标题", 200, 300);
        s2.pinned = true;
        s2.work_path = "不应覆盖".to_string();
        let state = SessionState {
            session: s2,
            messages: vec![
                Message {
                    role: "user".to_string(),
                    text: "同步消息一".to_string(),
                    created: 200,
                    ..Default::default()
                },
                Message {
                    role: "assistant".to_string(),
                    text: "同步消息二".to_string(),
                    created: 201,
                    ..Default::default()
                },
            ],
            nodes: vec![node("n2", "写错的会话", "同步后节点", 220)],
        };
        store.sync_frontend_state(&[state]).unwrap();
        let got = store.get_session("s2").unwrap().unwrap();
        assert_eq!(got.title, "同步标题");
        assert!(got.pinned);
        assert_eq!(got.work_path, ""); // 同步冲突不更新 work_path（与 sidecar 一致）
        assert_eq!(store.list_messages("s2").unwrap().len(), 2);
        let n2 = store.get_node("n2").unwrap().unwrap();
        assert_eq!(n2.session_id, "s2");
        assert_eq!(n2.body, "同步后节点");
        // 再次同步消息是替换不是追加
        let state2 = SessionState {
            session: session("s2", "同步标题", 200, 400),
            messages: vec![Message {
                role: "user".to_string(),
                text: "只剩一条".to_string(),
                created: 200,
                ..Default::default()
            }],
            nodes: vec![],
        };
        store.sync_frontend_state(&[state2]).unwrap();
        assert_eq!(store.list_messages("s2").unwrap().len(), 1);
        // 行数自检
        let counts = store.table_counts().unwrap();
        assert_eq!(counts.iter().find(|(t, _)| *t == "sessions").unwrap().1, 1);
    }

    #[test]
    fn compat_old_schema_db_opens_and_nulls_coalesce() {
        // 模拟 sidecar 现库：用与 server.mjs 逐字相同的 DDL 建子集表
        // （缺 accounts/providers/plugins/kv/mistakes），塞历史 NULL 行。
        let dir = TempDir::new("old");
        let path = dir.db();
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(
                "CREATE TABLE sessions(id TEXT PRIMARY KEY, title TEXT, parent TEXT, pinned INTEGER DEFAULT 0,
                 archived INTEGER DEFAULT 0, goal TEXT DEFAULT '', work_path TEXT DEFAULT '', created INTEGER, updated INTEGER);
                 CREATE TABLE messages(id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT,
                 text TEXT, meta TEXT DEFAULT '', created INTEGER);
                 CREATE TABLE nodes(id TEXT PRIMARY KEY, session_id TEXT, title TEXT, body TEXT, kind TEXT,
                 tags TEXT DEFAULT '[]', sem_keys TEXT DEFAULT '[]', score INTEGER DEFAULT 0, layer TEXT DEFAULT 'L1',
                 parent TEXT, created INTEGER);
                 INSERT INTO sessions(id,title,parent,pinned,archived,goal,work_path,created,updated)
                 VALUES('old1',NULL,NULL,NULL,NULL,NULL,NULL,111,222);
                 INSERT INTO messages(session_id,role,text,meta,created) VALUES('old1','user','旧消息内容',NULL,115);
                 INSERT INTO nodes(id,session_id,title,body,kind,tags,sem_keys,score,layer,parent,created)
                 VALUES('oldn1','old1',NULL,'旧节点正文',NULL,NULL,NULL,NULL,NULL,NULL,120);
                 CREATE TABLE plugins(name TEXT PRIMARY KEY, version TEXT DEFAULT '', manifest TEXT DEFAULT '{}',
                 enabled INTEGER DEFAULT 1, installed_at INTEGER);
                 INSERT INTO plugins(name,version,manifest,enabled,installed_at)
                 VALUES('oldplug','0.9','{}',0,130);",
            )
            .unwrap();
        }
        let store = Store::open(&path).unwrap();
        assert!(store.recovered().is_none());
        assert!(store.missing_tables().unwrap().is_empty()); // 缺表已补齐
        let s = store.get_session("old1").unwrap().unwrap();
        assert_eq!(s.title, "");
        assert!(!s.pinned);
        assert_eq!(s.created, 111);
        assert_eq!(store.list_messages("old1").unwrap()[0].meta, "");
        let n = store.get_node("oldn1").unwrap().unwrap();
        assert_eq!(n.body, "旧节点正文");
        assert_eq!(n.tags, "[]");
        assert_eq!(n.layer, "L1");
        assert_eq!(n.score, 0);
        // 旧 plugins 表补列后旧行可读、新字段默认空
        let old_plug = store.get_plugin("oldplug").unwrap().unwrap();
        assert_eq!(old_plug.version, "0.9");
        assert!(!old_plug.enabled);
        assert_eq!(old_plug.category, "");
        assert_eq!(old_plug.source, "");
        assert!(store.set_plugin_scope("oldplug", "[\"c1\"]").unwrap());
        // 补齐的新表可直接用
        store.kv_set("k", "v").unwrap();
        assert_eq!(store.kv_get("k").unwrap().as_deref(), Some("v"));
    }

    #[test]
    fn corrupt_db_renamed_and_rebuilt() {
        let dir = TempDir::new("corrupt");
        let path = dir.db();
        std::fs::write(
            &path,
            b"this is not a sqlite database at all, garbage bytes",
        )
        .unwrap();
        std::fs::write(append_suffix(&path, "-wal"), b"fake wal").unwrap();
        std::fs::write(append_suffix(&path, "-shm"), b"fake shm").unwrap();

        let store = Store::open(&path).unwrap();
        let info = store.recovered().expect("应报告坏库恢复");
        assert!(info.hint.contains("损坏已重建"));
        let corrupt_name = info
            .corrupt_path
            .file_name()
            .unwrap()
            .to_string_lossy()
            .to_string();
        assert!(
            corrupt_name.starts_with("memchain.db.corrupt-"),
            "{corrupt_name}"
        );
        // 坏库主文件原样保留。假 -wal/-shm 在 SQLite 打开尝试时会被
        // 当作无效 WAL 清掉（node:sqlite 同样），不强求保留；后缀件
        // 改名逻辑由 recover_renames_wal_and_shm 单独覆盖。
        assert_eq!(
            std::fs::read(&info.corrupt_path).unwrap(),
            b"this is not a sqlite database at all, garbage bytes"
        );
        // 新库可用
        assert!(store.missing_tables().unwrap().is_empty());
        assert!(store.integrity_ok().unwrap());
        store.kv_set("after", "recovery").unwrap();
        drop(store);
        // 重开新库不再恢复，数据在
        let store = Store::open(&path).unwrap();
        assert!(store.recovered().is_none());
        assert_eq!(store.kv_get("after").unwrap().as_deref(), Some("recovery"));
    }

    #[test]
    fn recover_renames_wal_and_shm() {
        // 直接测改名逻辑：主文件与 -wal/-shm 一并改名为 .corrupt-<ts>{后缀}
        let dir = TempDir::new("recover");
        let path = dir.db();
        std::fs::write(&path, b"garbage main").unwrap();
        std::fs::write(append_suffix(&path, "-wal"), b"wal bytes").unwrap();
        std::fs::write(append_suffix(&path, "-shm"), b"shm bytes").unwrap();
        let (conn, info) = Store::recover(&path).unwrap();
        assert_eq!(std::fs::read(&info.corrupt_path).unwrap(), b"garbage main");
        assert_eq!(
            std::fs::read(append_suffix(&info.corrupt_path, "-wal")).unwrap(),
            b"wal bytes"
        );
        assert_eq!(
            std::fs::read(append_suffix(&info.corrupt_path, "-shm")).unwrap(),
            b"shm bytes"
        );
        // 重建的新库已建表
        let tables: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='table'",
                params![],
                |r| r.get(0),
            )
            .unwrap();
        assert!(tables >= TABLES.len() as i64);
    }

    #[test]
    fn directory_path_errors_without_renaming() {
        let dir = TempDir::new("dirpath");
        let result = Store::open(&dir.0);
        assert!(result.is_err());
        assert!(dir.0.is_dir()); // 目录没被改名挪走
    }

    /// 与 sidecar node:sqlite 的真实互通验证（默认忽略，手动跑）：
    /// 先用 node 建库写入 session 'from-node'，设 MEMCHAIN_TEST_DB 指向
    /// 该文件跑本测试（断言能读到并写入 'from-rust'），再用 node 读回。
    #[test]
    #[ignore = "需要 MEMCHAIN_TEST_DB 指向 node:sqlite 建的库，手动互通验证"]
    fn cross_compat_node_sqlite_db() {
        let path = std::env::var("MEMCHAIN_TEST_DB").expect("设 MEMCHAIN_TEST_DB");
        let store = Store::open(&path).unwrap();
        assert!(store.recovered().is_none());
        let s = store
            .get_session("from-node")
            .unwrap()
            .expect("应读到 node 写的会话");
        assert_eq!(s.title, "node 写的会话");
        assert_eq!(store.list_messages("from-node").unwrap().len(), 1);
        store
            .upsert_session(&session("from-rust", "rust 写的会话", 3000, 3000))
            .unwrap();
        store
            .append_message("from-rust", "user", "rust 写的消息", "", 3001)
            .unwrap();
    }
}
