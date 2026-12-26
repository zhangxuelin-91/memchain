// 聚合 token 速率表（并行效率）：每路累计输出 token 采样，
// 本地算 1s/5s 窗口 tok/s，聚合恒等于各路之和（不双计）。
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
}

export interface LaneRateSnapshot {
  lanes: LaneRateRow[];
  totalTokens: number;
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
  samples: { t: number; tokens: number }[];
}

function windowRate(l: LaneState, now: number, windowMs: number): number {
  if (l.tokens <= 0) return 0;
  const from = now - windowMs;
  let baseT = l.startedAt;
  let baseTokens = 0;
  for (let i = l.samples.length - 1; i >= 0; i--) {
    if (l.samples[i].t <= from) {
      baseT = l.samples[i].t;
      baseTokens = l.samples[i].tokens;
      break;
    }
  }
  const span = Math.min(windowMs, now - baseT) / 1000;
  if (span < 0.05) return 0;
  return Math.max(0, l.tokens - baseTokens) / span;
}

/** 纯聚合器（可单测）：喂每路累计 token，吐速率表快照。 */
export class LaneRateAggregator {
  private lanes = new Map<string, LaneState>();
  private order: string[] = [];
  private startedAt: number | null = null;

  reset(now = Date.now()): void {
    this.lanes.clear();
    this.order = [];
    this.startedAt = now;
  }

  push(frame: LaneRateFrame): void {
    const now = frame.at ?? Date.now();
    if (this.startedAt === null) this.startedAt = now;
    let l = this.lanes.get(frame.lane);
    if (!l) {
      const born = this.startedAt ?? now;
      l = {
        lane: frame.lane, model: frame.model ?? '', tokens: 0,
        estimated: false, hasReal: false, done: false, failed: false,
        startedAt: born, samples: [{ t: born, tokens: 0 }],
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
    if (frame.done !== undefined) l.done = frame.done;
    if (frame.failed !== undefined) l.failed = frame.failed;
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
        elapsedSecs: Math.max(0, (now - l.startedAt) / 1000),
        estimated: l.estimated,
        done: l.done,
        failed: l.failed,
      }));
    return {
      lanes,
      totalTokens: lanes.reduce((a, l) => a + l.tokens, 0),
      aggRate1s: lanes.reduce((a, l) => a + l.rate1s, 0),
      aggRate5s: lanes.reduce((a, l) => a + l.rate5s, 0),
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
