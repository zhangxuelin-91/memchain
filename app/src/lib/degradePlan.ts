// 降级路线纯逻辑（第9轮）：超级（本机三路+队友路）整轮失败时
// 不直接报错放弃，按 超级 → 本机三路 → 单路 逐级降级续跑；
// 但工具已执行（有副作用）/用户已停止/本地服务断连时不重试，
// 防副作用重跑、防停止后复活、防断连时空转烧时间。

export interface DegradeStage {
  kind: 'own' | 'single';
  slots: string[];
  label: string;
}

export interface DegradeInput {
  /** 本机三路（主+副1+副2，已选的） */
  ownSlots: string[];
  /** 队友超级路 */
  superSlots: string[];
  /** 本轮是否已执行过工具（副作用已发生） */
  toolRan: boolean;
  /** 用户是否已停止 */
  aborted: boolean;
  /** 本地服务是否在线（断连时重试走同一条死链，无意义） */
  connOnline: boolean;
  /** 失败原因文本（分类用） */
  errorText: string;
  /** ApiError.reason（network/aborted 等） */
  errorReason?: string;
}

/** 值得降级重试的失败：模型全挂/限流/超时/连接类；参数问题降了也白降 */
export function degradeWorthy(errorText: string, errorReason?: string): boolean {
  if (errorReason === 'aborted' || errorReason === 'network') return false;
  const m = String(errorText || '');
  if (/已停止|aborted|cancelled/i.test(m)) return false;
  if (/请求参数|bad request|invalid request|400/i.test(m)
    && !/全不可用|全部失败/.test(m)) return false;
  return /全不可用|全部失败|限流|429|超时|timeout|连接失败|连接中断|fetch failed|ECONN|ENOTFOUND|socket|dns|503|502|500|服务端|额度|密钥|未配置|空回复|没有返回|模型不存在|404|401|403|402/i
    .test(m);
}

/**
 * 降级阶段表（不含已失败的当前阶段）：
 * - 有队友路参与且本机路 ≥2：先降本机三路，再降单路（主路）
 * - 无队友路、本机 ≥2 路：直接降单路
 * - 本来就单路 / 无本机路但有队友路：降单条队友路（若当前不止一条）
 * - 工具已执行/已停止/断连/不值得：空表（明示失败，不重试）
 */
export function planDegrade(input: DegradeInput): DegradeStage[] {
  if (input.toolRan || input.aborted || !input.connOnline) return [];
  if (!degradeWorthy(input.errorText, input.errorReason)) return [];
  const own = input.ownSlots.filter(Boolean);
  const sup = input.superSlots.filter(Boolean);
  const stages: DegradeStage[] = [];
  if (sup.length && own.length >= 2) {
    stages.push({
      kind: 'own', slots: [...own],
      label: `队友路不可用，降级本机${own.length}路续跑`,
    });
  }
  const single = own[0] ?? sup[0];
  const currentCount = own.length + sup.length;
  if (single && currentCount > 1
    && !(stages.length && stages[stages.length - 1].slots.length === 1)) {
    stages.push({
      kind: 'single', slots: [single],
      label: own.length
        ? '多路仍不可用，降级单路（主模型）续跑'
        : '队友多路不可用，降级单条队友路续跑',
    });
  }
  return stages;
}
