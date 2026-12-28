// 过程播报面板（2026-12-28 Avery 三层口径）：
// 最外层只显示重要关键点如进度（子目标五段点亮+关键点
// 清单），有突破在中间显示表情包+红色外发光文字，思考
// 过程像 DSH 折叠展开（各路/事实/下一步/卡点/历史播报
// 默认收起，点开回看）。对话进度流与链式控制台共用同一
// 组件、同一份 trace 播报事件（同源同步）。签名门控：
// 播报签名不变时 memo 直接跳过重渲染，不闪烁。
import { memo, useMemo, useState } from 'react';
import {
  deriveNarration, narrationSignature, narrationTimeline,
  confidenceText, elapsedText,
  NARRATION_STAGES, type TraceEventLike,
} from '../lib/narration';

function NarrationPanelInner({ events, live, startedAt }: {
  events: TraceEventLike[]; live?: boolean; startedAt?: number;
}) {
  const sig = narrationSignature(events);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const snap = useMemo(() => deriveNarration(events), [sig]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const timeline = useMemo(() => narrationTimeline(events), [sig]);
  const [showThink, setShowThink] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  if (!snap) return null;
  const t0 = startedAt ?? timeline[0]?.at ?? snap.at;
  const subgoals = snap.subgoals ?? [];
  const keypoints = snap.keypoints ?? [];
  const bt = snap.breakthrough ?? null;
  return (
    <div className="narr-panel" role="status" aria-live="polite"
      aria-label="解题关键点进度">
      {subgoals.length > 0 && (
        <div className="narr-subgoals"
          aria-label={`进度 ${snap.progressPct ?? 0}%`}>
          {subgoals.map((g) => (
            <span key={g.name} className={`narr-subgoal ${g.state}`}>
              {g.state === 'done' ? '✓ ' : ''}{g.name}
            </span>
          ))}
          <span className="narr-eta">
            {snap.progressPct ?? 0}% · {snap.eta.text}
          </span>
        </div>
      )}
      <div className="narr-progress" role="progressbar"
        aria-valuenow={snap.progressPct ?? 0} aria-valuemin={0}
        aria-valuemax={100} aria-label="子目标进度">
        <span style={{ width: `${snap.progressPct ?? 0}%` }} />
      </div>
      {bt ? (
        <div className="narr-breakthrough" role="alert">
          <span className="narr-bt-emoji" aria-hidden="true">{bt.emoji}</span>
          <span className="narr-bt-text">{bt.title}：{bt.text}</span>
          {bt.evidence && (
            <span className="narr-bt-ev">证据：{bt.evidence}</span>
          )}
        </div>
      ) : (
        <div className="narr-kp-headline">
          {snap.kpHeadline || '尚未突破：先侦察定型，找第一个关键点'}
        </div>
      )}
      {keypoints.length > 0 && (
        <div className="narr-keypoints">
          {keypoints.map((k, i) => (
            <div key={i} className={`narr-keypoint lv-${k.level}`}>
              <span aria-hidden="true">{k.emoji}</span>
              <b>{k.title}</b>
              <span>{k.text}</span>
            </div>
          ))}
        </div>
      )}
      <div className="narr-meta">
        <span>{snap.stage}阶段 · 第 {snap.round} 轮</span>
        <span>{confidenceText(snap)}</span>
        <span>已用时 {elapsedText(snap.elapsedMs || (snap.at - t0))}</span>
        {!!snap.totalTokens && (
          <span>累计输出约 {snap.totalTokens} token</span>
        )}
        {live && <span>实时更新中</span>}
      </div>
      <button type="button" className="narr-history-btn"
        aria-expanded={showThink}
        onClick={() => setShowThink((v) => !v)}>
        {showThink ? '▾ 收起思考过程' : '▸ 展开思考过程'}
      </button>
      {showThink && (
        <div className="narr-think">
          <div className="narr-stages" aria-label={`当前阶段：${snap.stage}`}>
            {NARRATION_STAGES.map((s, i) => (
              <span key={s}
                className={`narr-stage${i === snap.stageIdx ? ' on' : ''}${i < snap.stageIdx ? ' done' : ''}`}>
                {s}
              </span>
            ))}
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
              </button>
              {showHistory && (
                <div className="narr-timeline">
                  {timeline.map((h, i) => (
                    <div key={i} className="narr-tl-item">
                      <span className="narr-tl-t">
                        {Math.max(0, Math.round((h.at - t0) / 1000))}s
                      </span>
                      {h.stage && (
                        <span className="narr-tl-stage">{h.stage}</span>
                      )}
                      <span>{h.text}</span>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

const NarrationPanel = memo(NarrationPanelInner, (prev, next) =>
  prev.live === next.live
  && prev.startedAt === next.startedAt
  && narrationSignature(prev.events) === narrationSignature(next.events));
export default NarrationPanel;
