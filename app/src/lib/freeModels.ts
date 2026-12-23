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
    id: 'gemini', name: 'Google Gemini 免费层', category: 'free',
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
    return [...new Set([...cur, ...fetched.filter(isFreeModelId)])];
  }
  return fetched.length <= 10 ? [...new Set([...cur, ...fetched])] : [...cur];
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
  return raw && typeof raw === 'object' ? raw : {};
}

export function recordHealth(slot: string, ok: boolean, error = ''): ModelHealth {
  const all = loadHealth();
  const cur: ModelHealth = all[slot] ?? {
    slot, ok: 0, fail: 0, lastOkAt: 0, lastFailAt: 0, cooldownUntil: 0, lastError: '',
  };
  const now = Date.now();
  if (ok) {
    cur.ok += 1; cur.lastOkAt = now; cur.cooldownUntil = 0; cur.lastError = '';
  } else {
    cur.fail += 1; cur.lastFailAt = now; cur.lastError = error.slice(0, 160);
    // 熔断：连续失败越多冷却越久，封顶 5 分钟；成功即清零
    const streak = Math.min(5, cur.fail);
    cur.cooldownUntil = now + Math.min(300_000, 15_000 * 2 ** (streak - 1));
  }
  all[slot] = cur;
  lsSet(HEALTH_KEY, all);
  return cur;
}

/** 健康分 0..100：成功率为主，冷却中直接压低 */
export function healthScore(h: ModelHealth | undefined, now = Date.now()): number {
  if (!h || h.ok + h.fail === 0) return 60; // 未测过给中性分
  const rate = h.ok / (h.ok + h.fail);
  let score = Math.round(rate * 100);
  if (h.cooldownUntil > now) score = Math.min(score, 20);
  return score;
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
  return primary && valid.has(primary) ? [primary, ...rest] : rest;
}

/** 哪些错误值得切备用模型：限流/服务端/网络/超时；密钥错也切（换一家能救） */
export function shouldFailover(status: number | undefined, reason?: string): boolean {
  if (reason === 'aborted') return false;
  if (reason === 'network') return true;
  if (status === undefined) return true;
  return status === 401 || status === 403 || status === 404
    || status === 408 || status === 429 || status >= 500;
}
