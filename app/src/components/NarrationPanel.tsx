// 过程播报面板（0.7.5 U1/U2 真实口径）：只显真实关键点
// （带证据事实分级）、突破红光、各路真实状态/在做什么、
// 已用时与卡点；无真实分母不显阶段五段/百分比/ETA。
// 本轮无帧显「等待首帧」，旧轮带「上一轮」标，不冒充实时。
// 思考过程折叠展开（各路/事实/下一步/卡点/历史播报默认
// 收起）。0.7.7 B 路：外层只关键点行（突破/关键点截断
// 常显），置信/token/轮次等播报明细进折叠；对话流由
// TracePanel 单一折叠受控（detailOpen），控制台自带开关。
// 对话进度流与链式控制台共用同一组件、同一份
// trace 播报事件（同源同步）。签名门控：播报签名不变时
// memo 直接跳过重渲染，不闪烁；live 已用时本地 1s tick。
import { memo, useEffect, useMemo, useState } from 'react';
import {
  deriveNarration, narrationSignature, narrationTimeline,
  confidenceText, elapsedText, type TraceEventLike,
} from '../lib/narration';
import { capKeypoints } from '../lib/keyProcess';

function NarrationPanelInner({ events, live, startedAt, roundLabel, waiting, detailOpen }: {
  events: TraceEventLike[]; live?: boolean; startedAt?: number;
  /** 本轮实时 / 上一轮 / 等待首帧（U1 绑定本轮 id） */
  roundLabel?: string;
  /** 本轮已开始但尚无真实帧 */
  waiting?: boolean;
  /** 受控折叠（对话流 TracePanel 单一 DSH 折叠）：传入时
   *  不再自带展开按钮，小过程明细随外层折叠开合 */
  detailOpen?: boolean;
}) {
  const sig = narrationSignature(events);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const snap = useMemo(() => deriveNarration(events), [sig]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const timeline = useMemo(() => narrationTimeline(events), [sig]);
  const [ownThink, setOwnThink] = useState(false);
  const showThink = detailOpen ?? ownThink;
  const [showHistory, setShowHistory] = useState(false);
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!live && !waiting) return;
    const t = window.setInterval(() => setTick((x) => x + 1), 1000);
    return () => window.clearInterval(t);
  }, [live, waiting]);
  if (!snap) {
    if (!live && !waiting) return null;
    return (
      <div className="narr-panel" role="status" aria-live="polite"
        aria-label="过程播报等待首帧">
        <div className="narr-kp-headline">
          等待首帧：本轮尚无真实播报事件
          {startedAt ? `（已用时 ${elapsedText(Date.now() - startedAt)}）` : ''}
        </div>
        {roundLabel && (
          <div className="narr-meta"><span>{roundLabel}</span></div>
        )}
      </div>
    );
  }
  const t0 = startedAt ?? timeline[0]?.at ?? snap.at;
  const { shown: keypoints, hidden: hiddenKeypoints } =
    capKeypoints(snap.keypoints ?? []);
  const bt = snap.breakthrough ?? null;
  const elapsedMs = live
    ? Math.max(0, Date.now() - t0)
    : (snap.elapsedMs || Math.max(0, snap.at - t0));
  return (
    <div className="narr-panel" role="status" aria-live="polite"
      aria-label="关键点进度">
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
          {snap.kpHeadline || snap.headline || '暂无关键点'}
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
          {hiddenKeypoints > 0 && (
            <div className="narr-keypoint narr-kp-more">
              另有 {hiddenKeypoints} 条关键点，展开小过程回看
            </div>
          )}
        </div>
      )}
      {snap.stuck && (
        <div className="narr-stuck narr-stuck-outer">
          <b>卡在哪</b>{snap.stuck}
        </div>
      )}
      {(roundLabel || live) && (
        <div className="narr-meta">
          {roundLabel && <span>{roundLabel}</span>}
          {live && <span>实时更新中</span>}
        </div>
      )}
      {detailOpen === undefined && (
        <button type="button" className="narr-history-btn"
          aria-expanded={showThink}
          onClick={() => setOwnThink((v) => !v)}>
          {showThink ? '▾ 收起思考过程' : '▸ 展开思考过程'}
        </button>
      )}
      {showThink && (
        <div className="narr-think">
          <div className="narr-meta">
            {snap.round > 1 && <span>第 {snap.round} 轮</span>}
            <span>{confidenceText(snap)}</span>
            <span>已用时 {elapsedText(elapsedMs)}</span>
            {!!snap.totalTokens && (
              <span>累计输出约 {snap.totalTokens} token</span>
            )}
          </div>
          <p className="narr-text">{snap.text}</p>
          <div className="narr-lanes">
            {snap.lanes.map((l) => (
              <div key={l.label} className="narr-lane">
                <b>{l.role}</b>
                <span className="narr-lane-label">{l.label}</span>
                <span className="narr-lane-state">{l.state}</span>
                {l.doing && (
                  <span className="narr-lane-doing">{l.doing}</span>
                )}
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
          {snap.next && (
            <div className="narr-next"><b>下一步</b>{snap.next}</div>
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
  && prev.waiting === next.waiting
  && prev.roundLabel === next.roundLabel
  && prev.startedAt === next.startedAt
  && prev.detailOpen === next.detailOpen
  && narrationSignature(prev.events) === narrationSignature(next.events));
export default NarrationPanel;
