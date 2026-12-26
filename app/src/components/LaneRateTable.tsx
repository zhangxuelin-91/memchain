// 聚合 token 速率表（并行效率）：进度面板内实时显示每路
// （队友名+模型名）与聚合 tok/s（1s/5s 窗口）、总 token、
// 已用时。数据走 lib/laneRate 总线自订阅，不进全局 store；
// 黑白线性风，无原生 alert，估算明示标注。
import { useEffect, useState } from 'react';
import {
  laneRateSnapshot, laneRateSubscribe, laneRateVersion,
} from '../lib/laneRate';
import { useAppStore } from '../store/useAppStore';
import './LaneRateTable.css';

const IconGauge = (
  <svg viewBox="0 0 24 24" width="14" height="14" fill="none"
    stroke="currentColor" strokeWidth="1.8"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M4 14a8 8 0 1 1 16 0" />
    <path d="M12 14l4-4" />
    <path d="M2.5 19h19" />
  </svg>
);

function fmtRate(v: number): string {
  return v >= 100 ? String(Math.round(v)) : v.toFixed(1);
}

export default function LaneRateTable({ live }: { live: boolean }) {
  const [, setTick] = useState(0);
  const models = useAppStore((s) => s.models);
  useEffect(() => laneRateSubscribe(() => setTick(laneRateVersion())), []);
  // 生成中每 250ms 重算窗口（无新帧时速率自然回落，不假装还在涨）
  useEffect(() => {
    if (!live) return;
    const t = window.setInterval(() => setTick((x) => x + 1), 250);
    return () => window.clearInterval(t);
  }, [live]);
  const snap = laneRateSnapshot();
  if (!snap.lanes.length) return null;
  // 超级智能体路的 model 是授权 id，映射回「队友名 · 模型」
  const labelOf = (model: string): string => {
    if (!model) return '';
    const hit = models.find(
      (m) => m.providerId === 'team-super' && m.id.endsWith(` / ${model}`));
    return hit ? hit.name : model;
  };
  return (
    <div className="lane-rate" role="table" aria-label="各路 token 速率">
      <div className="lane-rate-head">
        {IconGauge}
        <span>
          聚合 {snap.estimated ? '≈' : ''}{fmtRate(snap.aggRate1s)} tok/s
          <span className="lane-rate-sub">
            （5s 窗口 {fmtRate(snap.aggRate5s)} tok/s · 共 {snap.totalTokens} token
            {snap.estimated ? ' · 含估算' : ' · usage真值'} · 已用 {snap.elapsedSecs.toFixed(0)}s）
          </span>
        </span>
      </div>
      {snap.lanes.map((l) => (
        <div className="lane-rate-row" role="row" key={l.lane}>
          <span className={`lane-rate-dot${l.done ? (l.failed ? ' failed' : ' done') : ' live'}`}
            aria-hidden="true" />
          <span className="lane-rate-name">
            {l.lane}
            {labelOf(l.model) && (
              <span className={`lane-rate-model${l.model.includes('替补中') ? ' sub' : ''}`}>
                {' '}· {labelOf(l.model)}
              </span>
            )}
          </span>
          <span className="lane-rate-num">{fmtRate(l.rate1s)} tok/s</span>
          <span className="lane-rate-num lane-rate-sub">
            5s {fmtRate(l.rate5s)}
          </span>
          <span className="lane-rate-num">
            {l.tokens} token{l.estimated ? '（估算）' : ''}
            {l.reasoningTokens > 0 ? ` · 推理${l.reasoningTokens}` : ''}
          </span>
          <span className="lane-rate-num lane-rate-sub">
            {l.phase ? `${l.phase} · ` : ''}
            模型{l.modelSecs.toFixed(0)}s/工具{l.toolSecs.toFixed(0)}s
            {' · '}{l.done ? (l.failed ? '失败' : '完成') : `${l.elapsedSecs.toFixed(0)}s`}
          </span>
        </div>
      ))}
    </div>
  );
}
