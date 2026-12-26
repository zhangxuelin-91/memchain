// 模型替补（failover）引擎：每路一条替补链（主选 + 按序替补），
// 主模型掉线自动切替补不中断当前轮，恢复后冷却+滞回再换回。
// 三运行时同语义镜像：本文件（sidecar 超级多路）、
// crates/memchain-agent/src/failover.rs（Rust 多智能体）、
// app/src/lib/freeModels.ts（单聊+配置+健康账本）。改语义三处同改。
//
// 状态（前端持久化、随请求传入、结果回传，前端为真源）：
//   laneState = { active, cooldownUntil, probeOk, primaryFails, switches }
//     active        当前实际在用的 slot（主选或某个替补）
//     cooldownUntil 主选冷却截止（ms epoch）；冷却期内后续轮直接走替补，
//                   不每轮先撞一次故障主模型
//     probeOk       冷却期满后试探主选的连续成功次数
//     primaryFails  主选连续失败次数（冷却退避倍数）
//   health[slot] = { ok, fail, streak, latencyEmaMs, lastCategory,
//                    categories:{类:次数}, lastOkAt, lastFailAt,
//                    cooldownUntil, lastError }
//
// 换回滞回：冷却期满不直接换回——先试探主选（本轮真用它），
// 连续成功 PROBE_OK_N 次才正式换回；试探失败立即回替补并
// 冷却翻倍（60s→120s→…→600s 封顶），不来回抖。
// 已产出内容（流式出字/工具已执行）后失败不切换：避免两段
// 拼接、工具副作用重跑；部分产出保留、错误明示。
// 全链都挂：抛错逐个列明每个 slot 的失败类别，不假装成功。

import { jitteredCooldown } from './innovation.mjs';

export const PROBE_OK_N = 2;
export const COOLDOWN_BASE_MS = 60_000;
export const COOLDOWN_CAP_MS = 600_000;
export const MAX_SUBSTITUTES = 6;
/** Retry-After 尊重上限：厂商说等多久就等多久，封顶 1 小时防假头锁死 */
export const RETRY_AFTER_CAP_MS = 3_600_000;

/** 从错误文本解析 Retry-After（core 把响应头拼进错误串
 * 「（Retry-After: 120s）」；也认 retry_after_ms / retry-after: 120）。
 * 无/畸形返回 0。限流冷却取 max(退避, Retry-After)，不提前撞限流。 */
export function parseRetryAfterMs(message = '') {
  const m = String(message || '');
  let hit = m.match(/retry[-_ ]?after([-_ ]?ms)?\s*[:=]\s*(\d+(?:\.\d+)?)\s*(ms|s|秒)?/i);
  if (!hit) return 0;
  const n = Number(hit[2]);
  if (!Number.isFinite(n) || n <= 0) return 0;
  const unit = (hit[3] || '').toLowerCase();
  const ms = (unit === 'ms' || hit[1]) ? n : n * 1000;
  return Math.min(RETRY_AFTER_CAP_MS, Math.round(ms));
}

export const CATEGORY_LABEL = {
  rate_limit: '限流', auth: '密钥/权限', quota: '额度不足',
  not_found: '模型不存在', timeout: '超时', server: '服务端故障',
  network: '连接失败', config: '未配置', empty: '空回复',
  bad_request: '请求参数问题', aborted: '已停止', unknown: '未知错误',
};

/** 错误分类：status 优先，文本关键词兜底（core 错误串含「模型接口 429：」等） */
export function classifyError(status, message = '', reason = '') {
  if (reason === 'aborted') return 'aborted';
  if (reason === 'provider_config') return 'config';
  const m = String(message || '');
  let st = typeof status === 'number' && status > 0 ? status : 0;
  if (!st) {
    const hit = m.match(/(?:模型接口|接口|HTTP)\s*(\d{3})\b/);
    if (hit) st = Number(hit[1]);
  }
  if (st === 429) return 'rate_limit';
  if (st === 401 || st === 403) return 'auth';
  if (st === 402) return 'quota';
  if (st === 404) return 'not_found';
  if (st === 408 || st === 504) return 'timeout';
  if (st >= 500) return 'server';
  if (st === 400 || st === 422) return 'bad_request';
  if (/限流|rate.?limit|too many requests|429/i.test(m)) return 'rate_limit';
  if (/空回复|没有返回内容|no content/i.test(m)) return 'empty';
  if (/超时|timed?\s?out|timeout|ETIMEDOUT/i.test(m)) return 'timeout';
  if (/连接失败|连接中断|ECONN|ENOTFOUND|fetch failed|network|socket|dns/i.test(m))
    return 'network';
  if (/未配置|没有.*密钥|无密钥|未添加|provider.*config/i.test(m)) return 'config';
  if (/密钥|unauthorized|invalid api key/i.test(m)) return 'auth';
  if (/额度|余额|insufficient|quota/i.test(m)) return 'quota';
  if (/已停止|aborted|cancelled|__memchain_lane_cancelled__/i.test(m)) return 'aborted';
  return 'unknown';
}

/** 值得切替补的类别：参数问题切了也白切、主动停止不切、未知不乱切 */
export function failoverWorthy(category) {
  return ['rate_limit', 'auth', 'quota', 'not_found', 'timeout',
    'server', 'network', 'config', 'empty'].includes(category);
}

/** 能力档位粗分（名字启发式，只用于「降级」标注，不参与选路）：
 *  替补档位低于主选 → 界面标「替补中·降级」 */
export function capabilityTier(slot) {
  const m = String(slot || '').toLowerCase();
  if (/(mini|flash|lite|nano|small|tiny|:free|free\b|[-_/](1|2|3|4|7|8)b\b)/.test(m)) return 1;
  if (/(max|ultra|pro\b|opus|o1|o3|o4|reasoner|[-_/](70|72|235|405|671)b\b)/.test(m)) return 3;
  return 2;
}
export const isDegraded = (primary, active) =>
  active !== primary && capabilityTier(active) < capabilityTier(primary);

/** 健康分 0..100：成功率为主，延迟与连续失败扣分，冷却中压到 ≤20 */
export function healthScore(h, now = Date.now()) {
  if (!h || !(h.ok + h.fail)) return 60; // 未测过中性分
  let score = Math.round((h.ok / (h.ok + h.fail)) * 100);
  const lat = h.latencyEmaMs || 0;
  if (lat > 60_000) score -= 20; else if (lat > 20_000) score -= 10;
  score -= Math.min(20, (h.streak || 0) * 5);
  if ((h.cooldownUntil || 0) > now) score = Math.min(score, 20);
  return Math.max(0, Math.min(100, score));
}

export function blankHealth(slot) {
  return { slot, ok: 0, fail: 0, streak: 0, latencyEmaMs: 0,
    lastCategory: '', categories: {}, lastOkAt: 0, lastFailAt: 0,
    cooldownUntil: 0, lastError: '' };
}

/** 记一笔健康账（原地改 health[slot] 并返回它） */
export function recordHealth(health, slot, ok, { ms = 0, category = '', error = '', now = Date.now(), retryAfterMs = 0 } = {}) {
  const h = health[slot] ?? (health[slot] = blankHealth(slot));
  if (ms > 0) h.latencyEmaMs = h.latencyEmaMs
    ? Math.round(h.latencyEmaMs * 0.7 + ms * 0.3) : Math.round(ms);
  if (ok) {
    h.ok += 1; h.streak = 0; h.lastOkAt = now;
    h.cooldownUntil = 0; h.lastError = ''; h.lastCategory = '';
  } else {
    h.fail += 1; h.streak = (h.streak || 0) + 1; h.lastFailAt = now;
    h.lastCategory = category || 'unknown';
    h.categories = h.categories || {};
    h.categories[h.lastCategory] = (h.categories[h.lastCategory] || 0) + 1;
    h.lastError = String(error || '').slice(0, 160);
    // 单模型熔断冷却（与旧账本同口径 15s 起翻倍、300s 封顶）：
    // 只影响健康分展示与同链排序提示，不单独决定选路（选路看 laneState）
    h.cooldownUntil = now + Math.max(
      Math.min(300_000, 15_000 * 2 ** Math.min(4, h.streak - 1)),
      Math.min(RETRY_AFTER_CAP_MS, retryAfterMs || 0));
  }
  return h;
}

export function blankLaneState(primary) {
  return { active: primary, cooldownUntil: 0, probeOk: 0,
    primaryFails: 0, switches: 0 };
}

/** 清洗外部传入的 laneState（前端持久化回传，不可信输入逐项钳制） */
export function sanitizeLaneState(raw, chain) {
  const st = blankLaneState(chain[0]);
  if (!raw || typeof raw !== 'object') return st;
  if (chain.includes(raw.active)) st.active = raw.active;
  const num = v => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
  st.cooldownUntil = num(raw.cooldownUntil);
  st.probeOk = Math.min(PROBE_OK_N, Math.trunc(num(raw.probeOk)));
  st.primaryFails = Math.min(10, Math.trunc(num(raw.primaryFails)));
  st.switches = Math.trunc(num(raw.switches));
  if (st.active === chain[0]) { st.cooldownUntil = 0; st.probeOk = 0; }
  return st;
}

/**
 * 本轮尝试顺序（纯函数）：
 * - 正常（active=主选）：主选 → 替补按配置序
 * - 替补中且主选冷却未满：active → 其后替补 → 其前替补 → 主选垫底
 *   （全替补都挂时主选作最后手段真试一次，不直接报错放弃）
 * - 替补中且冷却已满：主选试探在前 → active → 其余替补
 */
export function attemptOrder(chain, st, now = Date.now(), health = null) {
  const primary = chain[0];
  // 健康度排序：替补里健康冷却中的排到温暖替补之后（仍保留
  // 作最后手段真试）；主选位置不变（试探/垫底口径不被健康账改）
  const warmFirst = (slots) => {
    if (!health) return slots;
    const cooling = (x) => (health[x]?.cooldownUntil || 0) > now;
    const warm = slots.filter((x) => !cooling(x));
    return warm.length ? [...warm, ...slots.filter(cooling)] : slots;
  };
  if (!st || st.active === primary || !chain.includes(st.active))
    return { order: [primary, ...warmFirst(chain.slice(1))], probing: false };
  const idx = chain.indexOf(st.active);
  const rest = [...chain.slice(idx + 1), ...chain.slice(1, idx)];
  if (now < (st.cooldownUntil || 0))
    return { order: [...warmFirst([st.active, ...rest]), primary], probing: false };
  return { order: [primary, ...warmFirst([st.active, ...rest])], probing: true };
}

// V16：确定性抖动退避（多路同挂错开试探）+ Retry-After 优先
const cooldownFor = (fails, slot = '', errMsg = '') =>
  Math.max(jitteredCooldown(slot, fails, COOLDOWN_BASE_MS, COOLDOWN_CAP_MS),
    Math.min(COOLDOWN_CAP_MS, parseRetryAfterMs(errMsg)));

/**
 * 带替补执行一轮：call(slot) 返回文本或抛错（err 可带 .status/.reason/
 * .partial=true 表示已产出内容）。onEvent({kind,text,slot,category,at})
 * 进度明示切换/试探/换回。state/health 原地更新，调用方回传前端持久化。
 * 成功返回 { text, slot, degraded }；全挂抛错逐个列明。
 */
export async function runWithFailover({ chain, state = {}, health = {}, call, onEvent, now = Date.now }) {
  const clean = [...new Set(chain.filter(Boolean))].slice(0, MAX_SUBSTITUTES + 1);
  if (!clean.length) throw new Error('这一路还没选模型：先选主模型再发送');
  const primary = clean[0];
  const st = state && clean.includes(state.active) ? state : blankLaneState(primary);
  Object.assign(state, st); // 调用方持有同一对象看得到更新
  const emit = (kind, text, slot, category = '') =>
    onEvent?.({ kind, text, slot, category, at: now() });
  const { order, probing } = attemptOrder(clean, st, now(), health);
  if (probing)
    emit('lane-failover', `主模型 ${primary} 冷却期满，试探恢复（需连续成功 ${PROBE_OK_N} 次才换回，当前 ${st.probeOk}/${PROBE_OK_N}）`, primary);
  const failures = [];
  for (let i = 0; i < order.length; i++) {
    const slot = order[i];
    const t0 = now();
    try {
      const text = await call(slot);
      if (!String(text || '').trim()) {
        const e = new Error('模型返回空回复'); e.category = 'empty'; throw e;
      }
      recordHealth(health, slot, true, { ms: now() - t0, now: now() });
      if (slot === primary) {
        if (st.active !== primary) {
          // 试探成功：攒够连续次数才正式换回，防抖
          st.probeOk += 1; st.cooldownUntil = 0; // 下一轮继续试探攒次数
          if (st.probeOk >= PROBE_OK_N) {
            st.active = primary; st.cooldownUntil = 0;
            st.probeOk = 0; st.primaryFails = 0; st.switches += 1;
            emit('lane-failover', `主模型 ${primary} 已恢复（连续成功 ${PROBE_OK_N} 次），换回主模型`, primary);
          } else {
            emit('lane-failover', `主模型 ${primary} 试探成功 ${st.probeOk}/${PROBE_OK_N}，本轮用主模型，暂不正式换回`, primary);
          }
        } else { st.primaryFails = 0; st.probeOk = 0; }
      } else if (st.active !== slot) {
        st.active = slot; st.switches += 1;
        emit('lane-failover',
          `已切换替补模型 ${slot}${isDegraded(primary, slot) ? '（能力弱于主模型，降级运行）' : ''}，后续轮次继续用替补，主模型恢复后自动换回`,
          slot);
      }
      Object.assign(state, st); // V16 状态回写防续跑丢冷却
      return { text, slot, degraded: isDegraded(primary, slot) };
    } catch (e) {
      const category = e?.category
        || classifyError(e?.status, e?.message, e?.reason);
      const retryAfterMs = Math.max(
        Number(e?.retryAfterMs) || 0, parseRetryAfterMs(e?.message));
      // 停止/参数问题不是模型故障：不记健康账、不罚主选冷却
      // （旧口径用户点停止也把主选打进冷却，下一轮被迫走替补；
      // 试探中停止不清已攒的 probeOk）
      const penalize = category !== 'aborted' && category !== 'bad_request';
      if (penalize)
        recordHealth(health, slot, false,
          { ms: now() - t0, category, error: e?.message, now: now(), retryAfterMs });
      failures.push(`${slot}（${CATEGORY_LABEL[category] || category}）`);
      if (slot === primary && penalize && failoverWorthy(category)) {
        st.primaryFails += 1; st.probeOk = 0;
        const cool = Math.max(cooldownFor(st.primaryFails), retryAfterMs);
        st.cooldownUntil = now() + cool;
        if (st.active !== primary)
          emit('lane-failover',
            `主模型 ${primary} 仍不可用（${CATEGORY_LABEL[category]}），继续用替补 ${st.active}，${Math.round(cool / 1000)}s 后再试探`,
            primary, category);
      }
      const canSwitch = i < order.length - 1 && !e?.partial
        && failoverWorthy(category);
      if (!canSwitch) {
        Object.assign(state, st);
        if (e?.partial) throw e; // 部分产出已入黑板，上层保留明示
        // 不值得切换的错误（参数问题等）原样抛，不吞具体原因
        if (failures.length > 1 || failoverWorthy(category))
          throw new Error(`这一路模型全不可用：${failures.join('、')}。`
            + (e?.partial ? '已产出的部分保留在上方。' : '检查模型配置/额度后重试，或在设置里调整替补链。'));
        throw e;
      }
      emit('lane-failover',
        `${slot} 不可用（${CATEGORY_LABEL[category]}），切换替补 ${order[i + 1]} 继续本轮，上下文/黑板不丢`,
        order[i + 1], category);
    }
  }
  throw new Error(`这一路模型全不可用：${failures.join('、')}`);
}
