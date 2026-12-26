// 实时 tok/s 聚合（0.5.4，Avery：顶部 SLC 条旁实时显示每秒 token）。
// 全局滑窗计数：所有对话/多智能体各路生成时把新增 token（估算）
// 报进来，界面按最近窗口算聚合速率——超级智能体多路并行时
// 数字是各路之和，正是她要看的「算力叠加」。
import { useEffect, useState } from 'react';

const WINDOW_MS = 3000;
let cum = 0;
let samples: { t: number; cum: number }[] = [];

/** 报入新增生成 token 数（估算值即可，速率本身标 ≈） */
export function reportTokens(n: number): void {
  if (!Number.isFinite(n) || n <= 0) return;
  cum += n;
  const now = Date.now();
  samples.push({ t: now, cum });
  const cut = now - WINDOW_MS - 1000;
  while (samples.length > 2 && samples[0].t < cut) samples.shift();
}

/** 最近窗口聚合速率 tok/s；停生成后随窗口滑出自然归零 */
export function currentTokRate(now = Date.now()): number {
  const from = now - WINDOW_MS;
  // 窗口起点前最后一个样本作基线；没有则用最早样本
  let base = samples[0];
  for (const s of samples) {
    if (s.t <= from) base = s;
    else break;
  }
  if (!base || cum <= base.cum) return 0;
  const span = Math.min(WINDOW_MS, now - base.t);
  if (span < 300) return 0;
  return ((cum - base.cum) / span) * 1000;
}

/** 界面订阅：250ms 刷新一次速率（无生成时归零后停刷） */
export function useTokRate(): number {
  const [rate, setRate] = useState(0);
  useEffect(() => {
    const t = window.setInterval(() => {
      setRate((prev) => {
        const next = Math.round(currentTokRate());
        return next === prev ? prev : next;
      });
    }, 250);
    return () => window.clearInterval(t);
  }, []);
  return rate;
}
