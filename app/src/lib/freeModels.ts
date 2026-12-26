// 免费模型聚合目录：只聚合官方免费层（BYOK，用户自备各家 key），
// 不内置、不共享任何密钥，不绕限额。额度为 2026-12 公开资料快照，
// 以各提供商控制台/接口返回为准；目录带 verifiedAt 定期复核。
// GitHub Models 已于 2026-07-30 官方退役，只保留禁用条目防旧教程误导。

export interface FreeProviderPreset {
  id: string;
  name: string;
  category: 'free' | 'trial' | 'retired';
  baseUrl: string;
  quotaNote: string;
  keyNote: string;
  signupUrl: string;
  privacyNote?: string;
  /** 拉取后只勾这些模型（id 含 :free 或已知免费名单前缀） */
  freeOnly: boolean;
  verifiedAt: string;
  status: 'active' | 'retired';
  /** 旧版预设 id（已添加的同家提供商按别名认，不重复添加） */
  aliases?: string[];
}

export const FREE_PRESETS: FreeProviderPreset[] = [
  {
    id: 'siliconflow', name: '硅基流动（国内直连）', category: 'free',
    baseUrl: 'https://api.siliconflow.cn/v1',
    quotaNote: '指定小模型免费（需实名认证），中文模型多',
    keyNote: '官网注册后在 API 密钥页创建 key',
    signupUrl: 'https://cloud.siliconflow.cn/account/ak',
    freeOnly: false, verifiedAt: '2026-12-23', status: 'active',
  },
  {
    id: 'openrouter', name: 'OpenRouter 免费聚合', category: 'free',
    baseUrl: 'https://openrouter.ai/api/v1',
    quotaNote: ':free 模型 20 次/分 · 50 次/天（历史购满 $10 后 1000 次/天）',
    keyNote: '官网注册后创建 key；拉取后自动只勾 :free 模型',
    signupUrl: 'https://openrouter.ai/settings/keys',
    freeOnly: true, verifiedAt: '2026-12-23', status: 'active',
  },
  {
    id: 'groq', name: 'Groq 极速免费层', category: 'free',
    baseUrl: 'https://api.groq.com/openai/v1',
    quotaNote: '主聊天模型约 10 次/分 · 100 次/天 · 200K tokens/天（以控制台为准）',
    keyNote: 'GroqCloud 注册后创建 key，无需绑卡',
    signupUrl: 'https://console.groq.com/keys',
    freeOnly: false, verifiedAt: '2026-12-23', status: 'active',
  },
  {
    id: 'google', aliases: ['gemini'], name: 'Google Gemini 免费层', category: 'free',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    quotaNote: 'Flash/Flash-Lite 有免费额，长上下文强；限额按项目计',
    keyNote: 'AI Studio 创建 key',
    signupUrl: 'https://aistudio.google.com/apikey',
    privacyNote: '免费层提示词可能被用于改进 Google 产品，敏感对话慎用',
    freeOnly: false, verifiedAt: '2026-12-23', status: 'active',
  },
  {
    id: 'cloudflare-workers-ai', name: 'Cloudflare Workers AI', category: 'free',
    baseUrl: '',
    quotaNote: '每账号 10,000 Neurons/天，超额报错不扣费',
    keyNote: '需 Account ID + API Token，地址填 https://api.cloudflare.com/client/v4/accounts/<AccountID>/ai/v1',
    signupUrl: 'https://dash.cloudflare.com/profile/api-tokens',
    freeOnly: false, verifiedAt: '2026-12-23', status: 'active',
  },
  {
    id: 'cerebras', name: 'Cerebras（试用）', category: 'trial',
    baseUrl: 'https://api.cerebras.ai/v1',
    quotaNote: '无永久免费层：绑支付方式后 $5 试用额度/30 天',
    keyNote: '官网注册创建 key',
    signupUrl: 'https://cloud.cerebras.ai/',
    freeOnly: false, verifiedAt: '2026-12-23', status: 'active',
  },
  {
    id: 'github-models', name: 'GitHub Models（已退役）', category: 'retired',
    baseUrl: '',
    quotaNote: '2026-07-30 官方全面退役，旧端点与 PAT 均不可用',
    keyNote: '不要照旧教程填 GitHub PAT；改用上方免费层',
    signupUrl: 'https://blog.github.com/changelog/2026-07-30-github-models-is-now-retired/',
    freeOnly: false, verifiedAt: '2026-12-23', status: 'retired',
  },
];

// ---------- 引导式一键配置：剪贴板 key 识别 ----------
// 用户在官网自己登录创建 key 并复制，软件只在引导等待期间读剪贴板，
// 从里面挑出像该家 key 的一串自动填入。不自动注册、不绕验证码、
// 不拿别人的 key。识别保守：宁可没认出让用户手动粘贴，也不乱填。

/** 各家 key 的已知形状（公开格式，非密钥本身） */
const KEY_PATTERNS: Record<string, RegExp> = {
  openrouter: /sk-or-v1-[A-Za-z0-9_-]{20,}/,
  groq: /gsk_[A-Za-z0-9]{20,}/,
  google: /AIza[A-Za-z0-9_-]{20,}/,
  cerebras: /csk-[A-Za-z0-9]{20,}/,
  // 硅基流动 sk- 后纯字母数字；排除 sk-or- 等带连字符的别家格式
  siliconflow: /sk-[A-Za-z0-9]{32,}/,
};

/**
 * 从剪贴板文本里提取 API key：先按目标提供商的形状找，
 * 再按其他已知形状找（用户复制时可能带整页文字）；
 * 都没命中时，整段剪贴板恰好是单个 token 才接受。
 * 认不出返回 null（界面提示手动粘贴），绝不猜。
 */
export function extractApiKey(text: string, presetId?: string): string | null {
  if (!text) return null;
  const own = presetId ? KEY_PATTERNS[presetId] : undefined;
  if (own) {
    const m = text.match(own);
    if (m) return m[0];
  }
  if (!presetId) {
    for (const re of Object.values(KEY_PATTERNS)) {
      const m = text.match(re);
      if (m) return m[0];
    }
  } else if (own) return null; // 目标厂商格式没命中：不拿别家 key 填（防发错厂商）
  const t = text.trim();
  // 单 token 兜底（如 Cloudflare Token 无固定前缀）：
  // 无空格、非网址、长度与字符集像密钥、含字母和数字
  if (/^[A-Za-z0-9._~+/=-]{20,256}$/.test(t)
    && /[A-Za-z]/.test(t) && /[0-9]/.test(t)
    && !/^https?/i.test(t)) {
    return t;
  }
  return null;
}

/** 模型是否免费（导入时快照口径）：:free 后缀 / openrouter/free 路由 */
export function isFreeModelId(model: string): boolean {
  const m = model.trim().toLowerCase();
  return m.endsWith(':free') || m === 'openrouter/free';
}

/** 拉取后默认勾选集：freeOnly 提供商只勾免费模型，其余沿用少量全勾 */
export function defaultPickedModels(
  preset: FreeProviderPreset | null, fetched: string[], current: string[],
): string[] {
  const cur = new Set(current);
  if (preset?.freeOnly) {
    // 只勾免费：已选里的付费模型一并取消（旧勾选/手填也不能混进来误扣费）
    return [...new Set([...[...cur].filter(isFreeModelId),
      ...fetched.filter(isFreeModelId)])];
  }
  return [...cur]; // 非 freeOnly 也不自动全勾，防误勾付费模型，用户手动选
}

// ---------- 多源容灾：健康检查与故障链 ----------

export interface ModelHealth {
  slot: string;
  ok: number;
  fail: number;
  lastOkAt: number;
  lastFailAt: number;
  /** 熔断冷却截止（429/5xx 后短暂跳过） */
  cooldownUntil: number;
  lastError: string;
  /** 连续失败次数（成功清零）；旧账本无此字段时按冷却状态推断 */
  streak?: number;
  /** 延迟 EMA（ms，成功/失败都记）；健康分扣分依据 */
  latencyEmaMs?: number;
  /** 最近一次失败类别（rate_limit/timeout/network…） */
  lastCategory?: string;
  /** 各失败类别累计次数 */
  categories?: Record<string, number>;
}

/** 错误文本进账本前打码：上游报错偶尔回显 Authorization/密钥，不能落 localStorage */
export function redactSecrets(text: string): string {
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ••••')
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{10,}|gsk_[A-Za-z0-9_-]{8,}|xai-[A-Za-z0-9_-]{8,})\b/g, '••••');
}

const HEALTH_KEY = 'memchain-model-health-v1';
const FALLBACK_KEY = 'memchain-fallback-slots-v1';

function lsJson<T>(k: string, fallback: T): T {
  try {
    const v = localStorage.getItem(k);
    return v ? (JSON.parse(v) as T) : fallback;
  } catch { return fallback; }
}
function lsSet(k: string, v: unknown): void {
  try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* 存不了不挡对话 */ }
}

export function loadHealth(): Record<string, ModelHealth> {
  const raw = lsJson<Record<string, ModelHealth>>(HEALTH_KEY, {});
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  // 账本被旧版/手改写坏时逐项清洗，NaN 不能污染健康分排序
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
  const out: Record<string, ModelHealth> = {};
  for (const [slot, h] of Object.entries(raw)) {
    if (!h || typeof h !== 'object') continue;
    out[slot] = {
      slot, ok: num(h.ok), fail: num(h.fail),
      lastOkAt: num(h.lastOkAt), lastFailAt: num(h.lastFailAt),
      cooldownUntil: num(h.cooldownUntil),
      lastError: typeof h.lastError === 'string' ? h.lastError.slice(0, 160) : '',
      streak: typeof h.streak === 'number' ? num(h.streak) : undefined,
      latencyEmaMs: num(h.latencyEmaMs),
      lastCategory: typeof h.lastCategory === 'string'
        ? h.lastCategory.slice(0, 32) : '',
      categories: h.categories && typeof h.categories === 'object'
        && !Array.isArray(h.categories)
        ? Object.fromEntries(Object.entries(h.categories)
          .slice(0, 16).map(([k, v]) => [k.slice(0, 32), num(v)]))
        : {},
    };
  }
  return out;
}

export function saveHealth(all: Record<string, ModelHealth>): void {
  lsSet(HEALTH_KEY, all);
}

/** 原地记一笔健康账（替补引擎用，调用方统一 saveHealth） */
export function recordHealthInto(
  all: Record<string, ModelHealth>, slot: string, ok: boolean,
  opts: { ms?: number; category?: string; error?: string; now?: number; retryAfterMs?: number } = {},
): ModelHealth {
  const cur: ModelHealth = all[slot] ?? {
    slot, ok: 0, fail: 0, lastOkAt: 0, lastFailAt: 0, cooldownUntil: 0,
    lastError: '', latencyEmaMs: 0, lastCategory: '', categories: {},
  };
  const now = opts.now ?? Date.now();
  if (opts.ms && opts.ms > 0) {
    cur.latencyEmaMs = cur.latencyEmaMs
      ? Math.round(cur.latencyEmaMs * 0.7 + opts.ms * 0.3)
      : Math.round(opts.ms);
  }
  if (ok) {
    cur.ok += 1; cur.lastOkAt = now; cur.cooldownUntil = 0;
    cur.lastError = ''; cur.streak = 0; cur.lastCategory = '';
  } else {
    cur.fail += 1; cur.lastFailAt = now;
    cur.lastCategory = opts.category || 'unknown';
    cur.categories = cur.categories ?? {};
    cur.categories[cur.lastCategory] =
      (cur.categories[cur.lastCategory] ?? 0) + 1;
    cur.lastError = redactSecrets(opts.error ?? '').slice(0, 160);
    const prev = cur.streak ?? (cur.cooldownUntil > now ? 1 : 0);
    cur.streak = prev + 1;
    cur.cooldownUntil = now + Math.max(
      Math.min(300_000, 15_000 * 2 ** Math.min(4, cur.streak - 1)),
      Math.min(RETRY_AFTER_CAP_MS, opts.retryAfterMs ?? 0));
  }
  all[slot] = cur;
  return cur;
}

export function recordHealth(slot: string, ok: boolean, error = ''): ModelHealth {
  const all = loadHealth();
  const cur: ModelHealth = all[slot] ?? {
    slot, ok: 0, fail: 0, lastOkAt: 0, lastFailAt: 0, cooldownUntil: 0, lastError: '',
  };
  const now = Date.now();
  if (ok) {
    cur.ok += 1; cur.lastOkAt = now; cur.cooldownUntil = 0; cur.lastError = '';
    cur.streak = 0;
  } else {
    cur.fail += 1; cur.lastFailAt = now;
    cur.lastError = redactSecrets(error).slice(0, 160);
    // 熔断按连续失败算（不是终身累计）：成功过一次后单次失败只冷却 15s，
    // 不能因历史失败多就每次直接冷却数分钟
    const prev = cur.streak ?? (cur.cooldownUntil > now ? 1 : 0);
    cur.streak = prev + 1;
    const streak = Math.min(5, cur.streak);
    cur.cooldownUntil = now + Math.min(300_000, 15_000 * 2 ** (streak - 1));
  }
  all[slot] = cur;
  lsSet(HEALTH_KEY, all);
  return cur;
}

/** 健康分 0..100：成功率为主，延迟/连续失败扣分，冷却中压到 ≤20 */
export function healthScore(h: ModelHealth | undefined, now = Date.now()): number {
  if (!h || h.ok + h.fail === 0) return 60; // 未测过给中性分
  let score = Math.round((h.ok / (h.ok + h.fail)) * 100);
  const lat = h.latencyEmaMs ?? 0;
  if (lat > 60_000) score -= 20; else if (lat > 20_000) score -= 10;
  score -= Math.min(20, (h.streak ?? 0) * 5);
  if (h.cooldownUntil > now) score = Math.min(score, 20);
  return Math.max(0, Math.min(100, score));
}

export function loadFallbackSlots(): string[] {
  const v = lsJson<unknown>(FALLBACK_KEY, []);
  return Array.isArray(v) ? [...new Set(v.map(String).filter(Boolean))].slice(0, 6) : [];
}
export function saveFallbackSlots(slots: string[]): void {
  lsSet(FALLBACK_KEY, [...new Set(slots.filter(Boolean))].slice(0, 6));
}

/**
 * 故障链顺序：主模型在前，备用按健康分降序、冷却中的排最后；
 * 去重、剔除不在已配置模型里的失效槽位。纯函数可测。
 */
export function fallbackOrder(
  primary: string | null, fallbacks: string[], configured: string[],
  health: Record<string, ModelHealth>, now = Date.now(),
): string[] {
  const valid = new Set(configured);
  const rest = [...new Set(fallbacks)]
    .filter((s) => s && s !== primary && valid.has(s))
    .sort((a, b) => healthScore(health[b], now) - healthScore(health[a], now));
  const chain = primary && valid.has(primary) ? [primary, ...rest] : rest;
  // 冷却中的排到后面真跳过：主模型刚 429 进冷却时先走健康备用，
  // 不每条消息都先撞一次限流；全在冷却时保持原序照常尝试（用户已发送）
  const cooling = (slot: string) => (health[slot]?.cooldownUntil ?? 0) > now;
  const warm = chain.filter((slot) => !cooling(slot));
  return warm.length ? [...warm, ...chain.filter(cooling)] : chain;
}

/** 哪些错误值得切备用模型：限流/服务端/网络/超时；密钥错也切（换一家能救） */
export function shouldFailover(status: number | undefined, reason?: string): boolean {
  if (reason === 'aborted') return false;
  // reason=network 是本机 sidecar 连不上/断流：备用模型走同一条本地链，
  // 逐个试只会把全部备用打进冷却、拖慢报错，不切换
  if (reason === 'network') return false;
  // 主提供商未配置/无地址/无密钥（core 标 provider_config）：换备用能救
  if (reason === 'provider_config') return true;
  if (status === undefined || status === 0) return false;
  return status === 401 || status === 402 || status === 403 || status === 404
    || status === 408 || status === 409 || status === 425
    || status === 429 || status >= 500;
}

// ---------- 模型替补链：每路主选+按序替补、粘性状态、恢复滞回 ----------
// 三运行时同语义镜像：本文件（单聊+配置+健康账本）、
// sidecar/failover.mjs（超级多路）、crates/memchain-agent/src/
// failover.rs（Rust 多智能体）。改语义三处同改。
// 换回滞回：主选冷却期满先试探，连续成功 PROBE_OK_N 次才
// 正式换回；试探失败回替补且冷却翻倍（60s→…→600s），不抖。
// 已产出正文后失败不切换（防拼接）；全链挂逐个列明类别。

export const PROBE_OK_N = 2;
export const COOLDOWN_BASE_MS = 60_000;
export const COOLDOWN_CAP_MS = 600_000;
export const MAX_SUBSTITUTES = 6;
/** Retry-After 尊重上限：厂商说等多久就等多久，封顶 1 小时防假头锁死 */
export const RETRY_AFTER_CAP_MS = 3_600_000;

/** 从错误文本解析 Retry-After（core 把响应头拼进错误串
 * 「（Retry-After: 120s）」；也认 retry_after_ms / retry-after: 120） */
export function parseRetryAfterMs(message = ''): number {
  const hit = String(message || '').match(
    /retry[-_ ]?after([-_ ]?ms)?\s*[:=]\s*(\d+(?:\.\d+)?)\s*(ms|s|秒)?/i);
  if (!hit) return 0;
  const n = Number(hit[2]);
  if (!Number.isFinite(n) || n <= 0) return 0;
  const ms = ((hit[3] || '').toLowerCase() === 'ms' || hit[1]) ? n : n * 1000;
  return Math.min(RETRY_AFTER_CAP_MS, Math.round(ms));
}

export const CATEGORY_LABEL: Record<string, string> = {
  rate_limit: '限流', auth: '密钥/权限', quota: '额度不足',
  not_found: '模型不存在', timeout: '超时', server: '服务端故障',
  network: '连接失败', config: '未配置', empty: '空回复',
  bad_request: '请求参数问题', aborted: '已停止', unknown: '未知错误',
};

export function classifyError(
  status?: number, message = '', reason?: string,
): string {
  if (reason === 'aborted') return 'aborted';
  if (reason === 'provider_config') return 'config';
  // 本机 sidecar 断连不是模型故障：归 network 但 shouldFailover 拦
  if (reason === 'network') return 'network';
  let st = status && status > 0 ? status : 0;
  if (!st) {
    const hit = message.match(/(?:模型接口|接口|HTTP)\s*(\d{3})\b/);
    if (hit) st = Number(hit[1]);
  }
  if (st === 429) return 'rate_limit';
  if (st === 401 || st === 403) return 'auth';
  if (st === 402) return 'quota';
  if (st === 404) return 'not_found';
  if (st === 408 || st === 504) return 'timeout';
  if (st >= 500) return 'server';
  if (st === 400 || st === 422) return 'bad_request';
  const m = message;
  if (/限流|rate.?limit|too many requests/i.test(m)) return 'rate_limit';
  if (/空回复|没有返回内容/i.test(m)) return 'empty';
  if (/超时|timed?\s?out|timeout/i.test(m)) return 'timeout';
  if (/连接失败|连接中断|ECONN|ENOTFOUND|fetch failed/i.test(m)) return 'network';
  if (/未配置|没有.*密钥|无密钥/i.test(m)) return 'config';
  if (/密钥|unauthorized/i.test(m)) return 'auth';
  if (/额度|余额|insufficient|quota/i.test(m)) return 'quota';
  if (/已停止|aborted|cancelled/i.test(m)) return 'aborted';
  return 'unknown';
}

export function failoverWorthy(category: string): boolean {
  return ['rate_limit', 'auth', 'quota', 'not_found', 'timeout',
    'server', 'network', 'config', 'empty'].includes(category);
}

/** 能力档位粗分（名字启发式，只标「降级」，不参与选路） */
export function capabilityTier(slot: string): number {
  const m = slot.toLowerCase();
  if (/(mini|flash|lite|nano|small|tiny|:free|free\b|[-_/](1|2|3|4|7|8)b\b)/.test(m)) return 1;
  if (/(max|ultra|pro\b|opus|o1|o3|o4|reasoner|[-_/](70|72|235|405|671)b\b)/.test(m)) return 3;
  return 2;
}
export const isDegraded = (primary: string, active: string): boolean =>
  active !== primary && capabilityTier(active) < capabilityTier(primary);

/** 每路替补链配置（只存替补顺序，主选即各路当前模型） */
export interface FailoverChains {
  chat: string[];
  multi: [string[], string[], string[]];
}
const CHAINS_KEY = 'memchain-failover-chains-v1';
const cleanChain = (v: unknown): string[] => Array.isArray(v)
  ? [...new Set(v.map(String).filter(Boolean))].slice(0, MAX_SUBSTITUTES)
  : [];

export function loadChains(): FailoverChains {
  const raw = lsJson<Partial<FailoverChains> | null>(CHAINS_KEY, null);
  if (!raw || typeof raw !== 'object') {
    // 旧版全局备用名单迁移为单聊替补链，不丢用户已勾选
    return { chat: loadFallbackSlots(), multi: [[], [], []] };
  }
  const multi = Array.isArray(raw.multi) ? raw.multi : [];
  return {
    chat: cleanChain(raw.chat),
    multi: [cleanChain(multi[0]), cleanChain(multi[1]), cleanChain(multi[2])],
  };
}
export function saveChains(chains: FailoverChains): void {
  lsSet(CHAINS_KEY, {
    chat: cleanChain(chains.chat),
    multi: chains.multi.map(cleanChain),
  });
  // 旧键同步单聊链，旧版回滚时备用名单不丢
  saveFallbackSlots(cleanChain(chains.chat));
}

export interface LaneState {
  active: string;
  cooldownUntil: number;
  probeOk: number;
  primaryFails: number;
  switches: number;
}
export interface LaneStates {
  chat: LaneState | null;
  multi: (LaneState | null)[];
}
const STATES_KEY = 'memchain-failover-states-v1';

export function blankLaneState(primary: string): LaneState {
  return { active: primary, cooldownUntil: 0, probeOk: 0,
    primaryFails: 0, switches: 0 };
}
export function sanitizeLaneState(
  raw: unknown, chain: string[],
): LaneState {
  const st = blankLaneState(chain[0]);
  if (!raw || typeof raw !== 'object') return st;
  const r = raw as Partial<LaneState>;
  if (r.active && chain.includes(r.active)) st.active = r.active;
  const num = (v: unknown) =>
    (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
  st.cooldownUntil = num(r.cooldownUntil);
  st.probeOk = Math.min(PROBE_OK_N, Math.trunc(num(r.probeOk)));
  st.primaryFails = Math.min(10, Math.trunc(num(r.primaryFails)));
  st.switches = Math.trunc(num(r.switches));
  if (st.active === chain[0]) { st.cooldownUntil = 0; st.probeOk = 0; }
  return st;
}
export function loadLaneStates(): LaneStates {
  const raw = lsJson<Partial<LaneStates> | null>(STATES_KEY, null);
  if (!raw || typeof raw !== 'object') return { chat: null, multi: [null, null, null] };
  return {
    chat: (raw.chat as LaneState | null) ?? null,
    multi: [0, 1, 2].map((i) =>
      (Array.isArray(raw.multi) ? raw.multi[i] : null) ?? null),
  };
}
export function saveLaneStates(states: LaneStates): void {
  lsSet(STATES_KEY, states);
}

/** 本轮尝试顺序（与 JS/Rust 镜像同口径） */
export function attemptOrder(
  chain: string[], st: LaneState, now = Date.now(),
  health?: Record<string, ModelHealth> | null,
): { order: string[]; probing: boolean } {
  const primary = chain[0];
  // 健康度排序：替补里健康冷却中的排到温暖替补之后（仍保留
  // 作最后手段真试）；主选位置不变（试探/垫底口径不被健康账改）
  const warmFirst = (slots: string[]): string[] => {
    if (!health) return slots;
    const cooling = (x: string) => (health[x]?.cooldownUntil ?? 0) > now;
    const warm = slots.filter((x) => !cooling(x));
    return warm.length ? [...warm, ...slots.filter(cooling)] : slots;
  };
  if (st.active === primary || !chain.includes(st.active))
    return { order: [primary, ...warmFirst(chain.slice(1))], probing: false };
  const idx = chain.indexOf(st.active);
  const rest = [...chain.slice(idx + 1), ...chain.slice(1, idx)];
  if (now < st.cooldownUntil)
    return { order: [...warmFirst([st.active, ...rest]), primary], probing: false };
  return { order: [primary, ...warmFirst([st.active, ...rest])], probing: true };
}

const cooldownFor = (fails: number) => Math.min(
  COOLDOWN_CAP_MS, COOLDOWN_BASE_MS * 2 ** Math.max(0, fails - 1));

export interface FailoverEvent {
  kind: 'lane-failover';
  text: string;
  slot: string;
  category: string;
  at: number;
}

/**
 * 带替补执行一轮（单聊）：call(slot) 返回文本或抛错，错误可带
 * status/reason/partial（已出正文）。state/health 原地更新，
 * 调用方 saveLaneStates/saveHealth 持久化。
 */
export async function runWithFailover(args: {
  chain: string[];
  state: LaneState;
  health: Record<string, ModelHealth>;
  call: (slot: string) => Promise<string>;
  onEvent?: (ev: FailoverEvent) => void;
  onAttempt?: (slot: string, ok: boolean, ms: number, category: string) => void;
  now?: () => number;
}): Promise<{ text: string; slot: string; degraded: boolean }> {
  const now = args.now ?? Date.now;
  const chain = [...new Set(args.chain.filter(Boolean))]
    .slice(0, MAX_SUBSTITUTES + 1);
  if (!chain.length) throw new Error('这一路还没选模型：先选主模型再发送');
  const primary = chain[0];
  const st = args.state;
  if (!chain.includes(st.active)) Object.assign(st, blankLaneState(primary));
  const emit = (text: string, slot: string, category = '') =>
    args.onEvent?.({ kind: 'lane-failover', text, slot, category, at: now() });
  const { order, probing } = attemptOrder(chain, st, now(), args.health);
  if (probing)
    emit(`主模型 ${primary} 冷却期满，试探恢复（需连续成功 ${PROBE_OK_N} 次才换回，当前 ${st.probeOk}/${PROBE_OK_N}）`, primary);
  const failures: string[] = [];
  for (let i = 0; i < order.length; i++) {
    const slot = order[i];
    const t0 = now();
    try {
      const text = await args.call(slot);
      if (!text.trim()) {
        const e = new Error('模型返回空回复') as Error & { category?: string };
        e.category = 'empty';
        throw e;
      }
      recordHealthInto(args.health, slot, true, { ms: now() - t0, now: now() });
      args.onAttempt?.(slot, true, now() - t0, '');
      if (slot === primary) {
        if (st.active !== primary) {
          st.probeOk += 1; st.cooldownUntil = 0;
          if (st.probeOk >= PROBE_OK_N) {
            st.active = primary; st.probeOk = 0;
            st.primaryFails = 0; st.switches += 1;
            emit(`主模型 ${primary} 已恢复（连续成功 ${PROBE_OK_N} 次），换回主模型`, primary);
          } else {
            emit(`主模型 ${primary} 试探成功 ${st.probeOk}/${PROBE_OK_N}，本轮用主模型，暂不正式换回`, primary);
          }
        } else { st.primaryFails = 0; st.probeOk = 0; }
      } else if (st.active !== slot) {
        st.active = slot; st.switches += 1;
        emit(`已切换替补模型 ${slot}${isDegraded(primary, slot) ? '（能力弱于主模型，降级运行）' : ''}，后续轮次继续用替补，主模型恢复后自动换回`, slot);
      }
      return { text, slot, degraded: isDegraded(primary, slot) };
    } catch (e) {
      const err = e as {
        status?: number; reason?: string; category?: string;
        partial?: unknown; message?: string;
      };
      const category = err?.category
        ?? classifyError(err?.status, err?.message ?? '', err?.reason);
      // 本机 sidecar 断连（reason=network）不是模型故障：不记账不切换
      const localDown = err?.reason === 'network';
      const retryAfterMs = parseRetryAfterMs(err?.message ?? '');
      // 停止/参数问题不是模型故障：不记健康账、不罚主选冷却，
      // 试探中停止不清已攒的 probeOk
      const penalize = category !== 'aborted'
        && category !== 'bad_request' && !localDown;
      if (penalize)
        recordHealthInto(args.health, slot, false,
          { ms: now() - t0, category, error: err?.message ?? '', now: now(), retryAfterMs });
      if (penalize)
        args.onAttempt?.(slot, false, now() - t0, category);
      failures.push(`${slot}（${CATEGORY_LABEL[category] ?? category}）`);
      if (slot === primary && penalize && failoverWorthy(category)) {
        st.primaryFails += 1; st.probeOk = 0;
        const cool = Math.max(cooldownFor(st.primaryFails), retryAfterMs);
        st.cooldownUntil = now() + cool;
        if (st.active !== primary)
          emit(`主模型 ${primary} 仍不可用（${CATEGORY_LABEL[category]}），继续用替补 ${st.active}，${Math.round(cool / 1000)}s 后再试探`, primary, category);
      }
      const hasPartial = err?.partial === true
        || (typeof err?.partial === 'string' && err.partial.trim().length > 0);
      const canSwitch = i < order.length - 1 && !hasPartial
        && !localDown && failoverWorthy(category);
      if (!canSwitch) {
        if (hasPartial) throw e; // 部分回复由上层保留展示，不吞
        if ((failures.length > 1 || failoverWorthy(category))
          && category !== 'aborted' && !localDown)
          throw new Error(`这一路模型全不可用：${failures.join('、')}。`
            + (hasPartial ? '已产出的部分保留在上方。'
              : '检查模型配置/额度后重试，或在设置里调整替补链。'));
        throw e;
      }
      emit(`${slot} 不可用（${CATEGORY_LABEL[category]}），切换替补 ${order[i + 1]} 继续本轮，上下文/黑板不丢`, order[i + 1], category);
    }
  }
  throw new Error(`这一路模型全不可用：${failures.join('、')}`);
}
