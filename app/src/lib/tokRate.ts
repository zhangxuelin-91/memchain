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
  // 保留一个窗口外基线样本供插值（lump 跨度可达数分钟）
  while (samples.length > 2 && samples[1].t < cut) samples.shift();
}

/** 最近窗口聚合速率 tok/s；停生成后随窗口滑出自然归零 */
export function currentTokRate(now = Date.now()): number {
  // 窗口起点累计线性插值（与 laneRate/rate.rs 同口径）：
  // 缓冲整段 flush 的 lump 不再按 3s 窗口虚报 500 tok/s，
  // 按其跨越的等待时长摊开。
  if (!samples.length) return 0;
  const from = Math.max(now - WINDOW_MS, samples[0].t);
  const span = now - from;
  if (span < 300) return 0;
  let baseCum = cum;
  if (from <= samples[0].t) baseCum = samples[0].cum;
  else {
    for (let i = 0; i + 1 < samples.length; i++) {
      if (from <= samples[i + 1].t) {
        const dt = samples[i + 1].t - samples[i].t;
        baseCum = dt <= 0 ? samples[i + 1].cum
          : samples[i].cum + (samples[i + 1].cum - samples[i].cum)
            * ((from - samples[i].t) / dt);
        break;
      }
    }
  }
  if (cum <= baseCum) return 0;
  return ((cum - baseCum) / span) * 1000;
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
