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
    };
  }
  return out;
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
