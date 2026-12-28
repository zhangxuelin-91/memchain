// 聚合 token 速率表（并行效率）：每路累计输出 token 采样，
// 本地算 1s/5s 窗口 tok/s。聚合真算：各路窗口增量和 ÷
// 共同窗口时长（不是各路速率相加，年轻路分母小会虚高）。
// 数据来源：后端 lane-rate 事件（Rust 多智能体 / sidecar
// 超级智能体），usage 真值优先、无则估算并标注 estimated。
// 独立模块 + 事件总线：速率表组件自订阅，不进全局 store，
// 与其他路改动（勾选多选等）零冲突。

export interface LaneRateFrame {
  lane: string;
  model?: string;
  /** 本路累计输出 token（单调不减；usage 覆盖估算时可回落到真值） */
  tokens: number;
  estimated?: boolean;
  done?: boolean;
  failed?: boolean;
  at?: number;
  /** 当前阶段（规划中/等事实/汇总中/商讨第N轮…） */
  phase?: string;
  /** 推理 token（总 token 的子集） */
  reasoningTokens?: number;
  /** 工具执行累计耗时 ms（与模型等待分开） */
  toolMs?: number;
  /** 模型调用累计耗时 ms */
  modelMs?: number;
  /** 后端各路累计总和（lane-rate 帧 aggTokens；单路帧
   *  tokens 缺失/为 0 时以此为准，汇总不再 token=0） */
  aggTokens?: number;
}

export interface LaneRateRow {
  lane: string;
  model: string;
  tokens: number;
  rate1s: number;
  rate5s: number;
  elapsedSecs: number;
  estimated: boolean;
  done: boolean;
  failed: boolean;
  phase: string;
  reasoningTokens: number;
  toolSecs: number;
  modelSecs: number;
}

export interface LaneRateSnapshot {
  lanes: LaneRateRow[];
  totalTokens: number;
  /** 后端 aggTokens 累计（与 totalTokens 取大对齐） */
  aggTokens: number;
  aggRate1s: number;
  aggRate5s: number;
  elapsedSecs: number;
  estimated: boolean;
  active: boolean;
}

interface LaneState {
  lane: string;
  model: string;
  tokens: number;
  estimated: boolean;
  hasReal: boolean;
  done: boolean;
  failed: boolean;
  startedAt: number;
  /** 速率窗口起点：聚合 reset 时刻（首帧 token 是 reset 后
   * 这段时间生成的，分母从首帧算会虚高，如 12 路报 666） */
  rateFrom: number;
  doneAt: number | null;
  phase: string;
  reasoningTokens: number;
  toolMs: number;
  modelMs: number;
  samples: { t: number; tokens: number }[];
}

function windowDelta(l: LaneState, now: number, windowMs: number): number {
  if (l.tokens <= 0) return 0;
  // 窗口起点累计线性插值：非流式工具环 usage 整轮 lump
  // 到账，旧口径（一笔 5760 落进 5s 窗口报 1152 tok/s、
  // 1s 只剩 133）虚报尖峰且双口径打架；插值按 lump 跨越
  // 的等待时长摊开，与 Rust rate.rs 同口径。
  const from = Math.max(now - windowMs, l.rateFrom);
  let baseTokens = 0;
  const sm = l.samples;
  if (sm.length && from <= sm[0].t) baseTokens = sm[0].tokens;
  else {
    baseTokens = l.tokens;
    for (let i = 0; i + 1 < sm.length; i++) {
      if (from <= sm[i + 1].t) {
        const dt = sm[i + 1].t - sm[i].t;
        baseTokens = dt <= 0 ? sm[i + 1].tokens
          : sm[i].tokens + (sm[i + 1].tokens - sm[i].tokens)
            * ((from - sm[i].t) / dt);
        break;
      }
    }
  }
  return Math.max(0, l.tokens - baseTokens);
}

function windowRate(l: LaneState, now: number, windowMs: number): number {
  const from = Math.max(now - windowMs, l.rateFrom);
  const span = (now - from) / 1000;
  if (span < 0.05) return 0;
  return windowDelta(l, now, windowMs) / span;
}

/** 纯聚合器（可单测）：喂每路累计 token，吐速率表快照。 */
export class LaneRateAggregator {
  private aggTokens = 0;
  private lanes = new Map<string, LaneState>();
  private order: string[] = [];
  private startedAt: number | null = null;

  reset(now = Date.now()): void {
    this.aggTokens = 0;
    this.lanes.clear();
    this.order = [];
    this.startedAt = now;
  }

  push(frame: LaneRateFrame): void {
    if (frame.aggTokens !== undefined) {
      this.aggTokens = Math.max(this.aggTokens,
        Math.floor(frame.aggTokens) || 0);
    }
    const now = frame.at ?? Date.now();
    if (this.startedAt === null) this.startedAt = now;
    let l = this.lanes.get(frame.lane);
    if (!l) {
      // 路龄从本路首帧算（旧口径全路共用聚合起点，副2
      // 显示 696s 其实是整场墙钟、不是本路耗时）
      l = {
        lane: frame.lane, model: frame.model ?? '', tokens: 0,
        estimated: false, hasReal: false, done: false, failed: false,
        startedAt: now, rateFrom: this.startedAt ?? now,
        doneAt: null, phase: '',
        reasoningTokens: 0, toolMs: 0, modelMs: 0,
        samples: [{ t: now, tokens: 0 }],
      };
      this.lanes.set(frame.lane, l);
      this.order.push(frame.lane);
    }
    if (frame.model) l.model = frame.model;
    const tokens = Math.max(0, Math.floor(frame.tokens) || 0);
    // usage 真值覆盖估算时累计可回落；其余情况单调不减，
    // 迟到/重复帧不把总量打回去（防双计与倒退）。
    l.tokens = frame.estimated === false && l.estimated
      ? tokens
      : Math.max(l.tokens, tokens);
    // usage 真值定格后，迟到的估算帧不把标注翻回去
    if (frame.estimated === false) { l.estimated = false; l.hasReal = true; }
    else if (frame.estimated === true && !l.hasReal) l.estimated = true;
    if (frame.done !== undefined) {
      // done 冻结路龄；新一轮调用 done=false 解冻继续计
      if (frame.done && !l.done) l.doneAt = now;
      if (!frame.done) l.doneAt = null;
      l.done = frame.done;
    }
    if (frame.failed !== undefined) l.failed = frame.failed;
    if (frame.phase) l.phase = frame.phase;
    if (frame.reasoningTokens !== undefined) {
      l.reasoningTokens = Math.max(l.reasoningTokens, frame.reasoningTokens);
    }
    if (frame.toolMs !== undefined) l.toolMs = Math.max(l.toolMs, frame.toolMs);
    if (frame.modelMs !== undefined) l.modelMs = Math.max(l.modelMs, frame.modelMs);
    const last = l.samples[l.samples.length - 1];
    if (!last || last.tokens !== l.tokens || now - last.t >= 250) {
      l.samples.push({ t: now, tokens: l.tokens });
    }
    // 采样只留 6s 窗口 + 一个基线点
    while (l.samples.length > 2 && l.samples[1].t < now - 6000) {
      l.samples.shift();
    }
  }

  snapshot(now = Date.now()): LaneRateSnapshot {
    const lanes = this.order
      .map((id) => this.lanes.get(id))
      .filter((l): l is LaneState => !!l)
      .map((l) => ({
        lane: l.lane,
        model: l.model,
        tokens: l.tokens,
        rate1s: windowRate(l, now, 1000),
        rate5s: windowRate(l, now, 5000),
        elapsedSecs: Math.max(0,
          ((l.done && l.doneAt !== null ? l.doneAt : now) - l.startedAt) / 1000),
        estimated: l.estimated,
        done: l.done,
        failed: l.failed,
        phase: l.phase,
        reasoningTokens: l.reasoningTokens,
        toolSecs: l.toolMs / 1000,
        modelSecs: l.modelMs / 1000,
      }));
    // 聚合真算：增量和 ÷ 共同窗口（从聚合起点钳制）
    const agg = (windowMs: number): number => {
      const from = Math.max(now - windowMs, this.startedAt ?? now);
      const span = (now - from) / 1000;
      if (span < 0.05) return 0;
      let delta = 0;
      for (const id of this.order) {
        const l = this.lanes.get(id);
        if (l) delta += windowDelta(l, now, windowMs);
      }
      return delta / span;
    };
    return {
      lanes,
      // token 计量对齐：各路之和与后端 aggTokens 取大，
      // 任一口径有数汇总就不为 0（0.7.3 token=0 根因之一）
      totalTokens: Math.max(
        lanes.reduce((a, l) => a + l.tokens, 0), this.aggTokens),
      aggTokens: this.aggTokens,
      aggRate1s: agg(1000),
      aggRate5s: agg(5000),
      elapsedSecs: this.startedAt === null
        ? 0 : Math.max(0, (now - this.startedAt) / 1000),
      estimated: lanes.some((l) => l.estimated),
      active: lanes.some((l) => !l.done),
    };
  }
}

// ---------- 事件总线（api.runMulti 推帧，速率表组件订阅） ----------

const aggregator = new LaneRateAggregator();
const listeners = new Set<() => void>();
let version = 0;

function notify(): void {
  version++;
  for (const fn of listeners) fn();
}

export function laneRateReset(): void {
  aggregator.reset();
  notify();
}

export function laneRatePush(frame: LaneRateFrame): void {
  aggregator.push(frame);
  notify();
}

export function laneRateSnapshot(now = Date.now()): LaneRateSnapshot {
  return aggregator.snapshot(now);
}

export function laneRateSubscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

export function laneRateVersion(): number {
  return version;
}
