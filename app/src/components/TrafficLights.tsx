import { winAct } from '../lib/window';
// 窗口圆点：最大化点黑白化（原绿点），最小化/关闭保留黄/红便于辨认。
// invoke 失败经 onNotice 给人话提示，不静默无反应。
export default function TrafficLights({ onNotice }: {
  onNotice?: (text: string) => void;
}) {
  return <div id="mcTraffic">
    <button className="mc-dot yellow" title="最小化" aria-label="最小化" onClick={() => void winAct('minimize', onNotice)}><span>−</span></button>
    <button className="mc-dot max" title="最大化/还原" aria-label="最大化/还原" onClick={() => void winAct('toggle_maximize', onNotice)}><span>+</span></button>
    <button className="mc-dot red" title="关闭" aria-label="关闭" onClick={() => void winAct('close', onNotice)}><span>×</span></button>
  </div>;
}
