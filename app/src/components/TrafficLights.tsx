import { winAct } from '../lib/window';
export default function TrafficLights(){
  return <div id="mcTraffic">
    <button className="mc-dot yellow" title="最小化" onClick={()=>winAct('minimize')}><span>−</span></button>
    <button className="mc-dot green" title="最大化/还原" onClick={()=>winAct('toggle_maximize')}><span>+</span></button>
    <button className="mc-dot red" title="关闭" onClick={()=>winAct('close')}><span>×</span></button>
  </div>;
}
