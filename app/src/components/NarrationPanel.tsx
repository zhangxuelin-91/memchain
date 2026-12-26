// 过程播报面板：对话进度流与链式控制台共用同一组件、同一份
// trace 播报事件（同源同步）。签名门控：播报签名不变时 memo
// 直接跳过重渲染，心跳秒数变化不闪烁。黑白风格（只用主题
// 中性变量，无彩色、无原生 alert），历史播报时间线可回看。
import { memo, useMemo, useState } from 'react';
import {
  deriveNarration, narrationSignature, narrationTimeline,
  stageProgress, confidenceText, elapsedText,
  NARRATION_STAGES, type TraceEventLike,
} from '../lib/narration';

function NarrationPanelInner({ events, live, startedAt }: {
  events: TraceEventLike[]; live?: boolean; startedAt?: number;
}) {
  const sig = narrationSignature(events);
  // 签名门控推导：签名不变不重算快照/时间线
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const snap = useMemo(() => deriveNarration(events), [sig]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const timeline = useMemo(() => narrationTimeline(events), [sig]);
  const [showHistory, setShowHistory] = useState(false);
  if (!snap) return null;
  const t0 = startedAt ?? timeline[0]?.at ?? snap.at;
  return (
    <div className="narr-panel" role="status" aria-live="polite"
      aria-label="解题过程播报">
      <div className="narr-stages" aria-label={`当前阶段：${snap.stage}`}>
        {NARRATION_STAGES.map((s, i) => (
          <span key={s}
            className={`narr-stage${i === snap.stageIdx ? ' on' : ''}${i < snap.stageIdx ? ' done' : ''}`}>
            {s}
          </span>
        ))}
        <span className="narr-eta">{snap.eta.text}</span>
      </div>
      <div className="narr-progress" role="progressbar"
        aria-valuenow={stageProgress(snap)} aria-valuemin={0}
        aria-valuemax={100} aria-label="阶段进度">
        <span style={{ width: `${stageProgress(snap)}%` }} />
      </div>
      <div className="narr-meta">
        <span>{confidenceText(snap)}</span>
        <span>已用时 {elapsedText(snap.elapsedMs || (snap.at - t0))}</span>
        <span>第 {snap.round} 轮</span>
      </div>
      <p className="narr-text">{snap.text}</p>
      <div className="narr-lanes">
        {snap.lanes.map((l) => (
          <div key={l.label} className="narr-lane">
            <b>{l.role}</b>
            <span className="narr-lane-label">{l.label}</span>
            <span className="narr-lane-state">{l.state}</span>
            <span className="narr-lane-doing">{l.doing}</span>
          </div>
        ))}
      </div>
      {snap.facts.length > 0 && (
        <div className="narr-facts">
          <b>已产出的事实（{snap.factCount}）</b>
          {snap.facts.map((f, i) => (
            <div key={i} className="narr-fact">
              {f.text}
              {f.evidence
                ? <span className="narr-ev">证据：{f.evidence}</span>
                : <span className="narr-ev">（缺证据）</span>}
            </div>
          ))}
        </div>
      )}
      <div className="narr-next"><b>下一步</b>{snap.next}</div>
      {snap.stuck && (
        <div className="narr-stuck"><b>卡在哪</b>{snap.stuck}</div>
      )}
      {timeline.length > 1 && (
        <>
          <button type="button" className="narr-history-btn"
            aria-expanded={showHistory}
            onClick={() => setShowHistory((v) => !v)}>
            {showHistory ? '收起' : '回看'}历史播报（{timeline.length} 条）
            {live ? ' · 实时更新中' : ''}
          </button>
          {showHistory && (
            <div className="narr-timeline">
              {timeline.map((h, i) => (
                <div key={i} className="narr-tl-item">
                  <span className="narr-tl-t">
                    {Math.max(0, Math.round((h.at - t0) / 1000))}s
                  </span>
                  {h.stage && <span className="narr-tl-stage">{h.stage}</span>}
                  <span>{h.text}</span>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}

// memo 自定义比较：只看播报签名与 live，事件数组每帧新引用、
// 心跳秒数变化都不触发重渲染（签名门控不闪烁）
const NarrationPanel = memo(NarrationPanelInner, (prev, next) =>
  prev.live === next.live
  && prev.startedAt === next.startedAt
  && narrationSignature(prev.events) === narrationSignature(next.events));
export default NarrationPanel;
