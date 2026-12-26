//! V13 速度：串行清零调度器。创新点：把「一步等一步」变成
//! 依赖图——无依赖的步骤自动同层并行（层内真并发由执行层
//! 线程池承接，本模块算清层级与关键路径）、相同工具调用
//! 内容寻址去重（同参同工具只跑一次，多路共享结果）、
//! LRU 结果缓存（同输入跨轮次命中不重算）。与 Cairn 差异：
//! Cairn 的 explore/reason 是串行阶段机；忆链 V13 是 DAG
//! 调度 + 内容寻址缓存，速度来自「不做重复功 + 不等无关步」，
//! 不是堆更多模型烧 token。通用机制：只看依赖与内容哈希。

use std::collections::{HashMap, HashSet, VecDeque};

/// 一个可调度步骤（工具调用/模型步/检索步统一抽象）。
#[derive(Debug, Clone)]
pub struct Step {
    pub id: String,
    /// 依赖的步骤 id（必须先完成）。
    pub deps: Vec<String>,
    /// 预估耗时 ms（关键路径计算用；未知填 1）。
    pub est_ms: u64,
    /// 内容寻址键：同键 = 同一计算，可去重/走缓存（如
    /// "hex_decode:<fnv>"）。空 = 不可去重。
    pub cache_key: String,
}

impl Step {
    pub fn new(id: &str, deps: &[&str], est_ms: u64) -> Self {
        Step {
            id: id.to_string(),
            deps: deps.iter().map(|s| s.to_string()).collect(),
            est_ms,
            cache_key: String::new(),
        }
    }
    pub fn cached(mut self, key: &str) -> Self {
        self.cache_key = key.to_string();
        self
    }
}

/// 调度计划：并行层级 + 关键路径 + 去重映射。
#[derive(Debug, Clone, PartialEq)]
pub struct Schedule {
    /// 层级：同层无依赖，可真并行。
    pub levels: Vec<Vec<String>>,
    /// 关键路径预估耗时 ms（并行下限）。
    pub critical_path_ms: u64,
    /// 全串行耗时 ms（基线对照）。
    pub serial_ms: u64,
    /// 去重：被合并步骤 id -> 代表步骤 id（结果共享）。
    pub deduped: HashMap<String, String>,
    /// 成环/悬空依赖等具体问题（空 = 可执行）。
    pub issues: Vec<String>,
}

/// 内容寻址键：工具名 + 输入 FNV-1a（与 V12 checksums 同口径）。
pub fn content_key(tool: &str, input: &[u8]) -> String {
    let mut fnv: u64 = 0xcbf2_9ce4_8422_2325;
    for &c in input {
        fnv ^= c as u64;
        fnv = fnv.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{tool}:{fnv:016x}:{}", input.len())
}

/// 算调度计划：去重 → 拓扑分层 → 关键路径。纯函数可测。
pub fn plan_schedule(steps: &[Step]) -> Schedule {
    let mut issues = Vec::new();
    let ids: HashSet<&str> = steps.iter().map(|s| s.id.as_str()).collect();

    // 去重：同 cache_key 只留首个代表，其余共享结果
    let mut key_owner: HashMap<&str, &str> = HashMap::new();
    let mut deduped: HashMap<String, String> = HashMap::new();
    let mut live: Vec<&Step> = Vec::new();
    for s in steps {
        if !s.cache_key.is_empty() {
            if let Some(owner) = key_owner.get(s.cache_key.as_str()) {
                deduped.insert(s.id.clone(), owner.to_string());
                continue;
            }
            key_owner.insert(s.cache_key.as_str(), s.id.as_str());
        }
        live.push(s);
    }
    // 依赖重写：指向被去重步的依赖改指代表
    let resolve = |id: &str| -> String {
        deduped.get(id).cloned().unwrap_or_else(|| id.to_string())
    };

    let serial_ms: u64 = live.iter().map(|s| s.est_ms).sum();
    let mut indeg: HashMap<String, usize> = HashMap::new();
    let mut children: HashMap<String, Vec<String>> = HashMap::new();
    let est: HashMap<&str, u64> = live.iter().map(|s| (s.id.as_str(), s.est_ms)).collect();
    for s in &live {
        let mut d = 0;
        for dep in &s.deps {
            let dep = resolve(dep);
            if dep == s.id {
                continue;
            }
            if !ids.contains(dep.as_str()) {
                issues.push(format!("步骤 {} 依赖不存在的 {}", s.id, dep));
                continue;
            }
            d += 1;
            children.entry(dep).or_default().push(s.id.clone());
        }
        indeg.insert(s.id.clone(), d);
    }

    // Kahn 分层 + 关键路径 DP
    let mut levels: Vec<Vec<String>> = Vec::new();
    let mut longest: HashMap<String, u64> = HashMap::new();
    let mut frontier: Vec<String> = live.iter()
        .filter(|s| indeg[s.id.as_str()] == 0)
        .map(|s| s.id.clone())
        .collect();
    let mut placed = 0usize;
    while !frontier.is_empty() {
        for id in &frontier {
            let base = longest.get(id).cloned().unwrap_or(0);
            longest.insert(id.clone(), base + est[id.as_str()]);
        }
        placed += frontier.len();
        levels.push(frontier.clone());
        let mut next: Vec<String> = Vec::new();
        for id in &frontier {
            if let Some(ch) = children.get(id) {
                for c in ch {
                    // 关键路径：子步起点 = max(各父终点)
                    let cand = longest[id.as_str()];
                    let e = longest.entry(c.clone()).or_insert(0);
                    if cand > *e { *e = cand; }
                    let d = indeg.get_mut(c).unwrap();
                    *d -= 1;
                    if *d == 0 { next.push(c.clone()); }
                }
            }
        }
        frontier = next;
    }
    if placed < live.len() {
        let stuck: Vec<&str> = live.iter()
            .filter(|s| indeg[s.id.as_str()] > 0)
            .map(|s| s.id.as_str()).collect();
        issues.push(format!("依赖成环，无法调度：{}", stuck.join(", ")));
    }
    let critical_path_ms = longest.values().cloned().max().unwrap_or(0);
    Schedule { levels, critical_path_ms, serial_ms, deduped, issues }
}

/// LRU 结果缓存（跨轮次）：同内容键命中直接回结果，
/// 工具/检索不重算。容量有界，防无限涨内存。
pub struct ResultCache {
    cap: usize,
    map: HashMap<String, String>,
    order: VecDeque<String>,
    pub hits: u64,
    pub misses: u64,
}

impl ResultCache {
    pub fn new(cap: usize) -> Self {
        ResultCache { cap: cap.max(1), map: HashMap::new(), order: VecDeque::new(), hits: 0, misses: 0 }
    }
    pub fn get(&mut self, key: &str) -> Option<String> {
        match self.map.get(key).cloned() {
            Some(v) => {
                self.hits += 1;
                self.order.retain(|k| k != key);
                self.order.push_back(key.to_string());
                Some(v)
            }
            None => { self.misses += 1; None }
        }
    }
    pub fn put(&mut self, key: &str, value: String) {
        if self.map.insert(key.to_string(), value).is_none() {
            self.order.push_back(key.to_string());
        }
        while self.map.len() > self.cap {
            if let Some(old) = self.order.pop_front() {
                self.map.remove(&old);
            } else { break; }
        }
    }
    pub fn hit_rate(&self) -> f64 {
        let total = self.hits + self.misses;
        if total == 0 { 0.0 } else { self.hits as f64 / total as f64 }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 同题对照：6 步中 4 步无依赖。串行基线 600ms，
    /// V13 关键路径须 ≤ 串行的 1/2（mock 预估口径）。
    #[test]
    fn parallel_levels_beat_serial_baseline() {
        let steps = vec![
            Step::new("recon", &[], 100),
            Step::new("a", &["recon"], 100),
            Step::new("b", &["recon"], 100),
            Step::new("c", &["recon"], 100),
            Step::new("d", &["recon"], 100),
            Step::new("merge", &["a", "b", "c", "d"], 100),
        ];
        let s = plan_schedule(&steps);
        assert!(s.issues.is_empty(), "{:?}", s.issues);
        assert_eq!(s.serial_ms, 600);
        assert_eq!(s.critical_path_ms, 300);
        assert_eq!(s.levels.len(), 3);
        assert_eq!(s.levels[1].len(), 4, "中间层 4 路并行");
    }

    #[test]
    fn dedup_same_content_key() {
        let k = content_key("hex_decode", b"abcd");
        let steps = vec![
            Step::new("x", &[], 50).cached(&k),
            Step::new("y", &[], 50).cached(&k),
            Step::new("z", &["y"], 10),
        ];
        let s = plan_schedule(&steps);
        assert_eq!(s.deduped.get("y").map(|v| v.as_str()), Some("x"));
        assert_eq!(s.serial_ms, 60, "去重后少算一步");
        assert!(s.issues.is_empty());
    }

    #[test]
    fn cycle_and_dangling_reported_not_hung() {
        let steps = vec![
            Step::new("a", &["b"], 1),
            Step::new("b", &["a"], 1),
            Step::new("c", &["ghost"], 1),
        ];
        let s = plan_schedule(&steps);
        assert!(s.issues.iter().any(|i| i.contains("成环")));
        assert!(s.issues.iter().any(|i| i.contains("ghost")));
    }

    #[test]
    fn lru_cache_hit_and_evict() {
        let mut c = ResultCache::new(2);
        c.put("k1", "v1".into());
        c.put("k2", "v2".into());
        assert_eq!(c.get("k1").as_deref(), Some("v1"));
        c.put("k3", "v3".into()); // 淘汰最久未用 k2
        assert!(c.get("k2").is_none());
        assert_eq!(c.get("k3").as_deref(), Some("v3"));
        assert!(c.hit_rate() > 0.5);
    }
}
