// Tauri 窗口控制：优先全局 API，回退 __TAURI_INTERNALS__.invoke（0.3.16 圆点根因修复）
type Invoke=(cmd:string,args?:unknown)=>Promise<unknown>;
const invoke=():Invoke|null=>{
  const w=window as unknown as Record<string,any>;
  return w.__TAURI__?.core?.invoke ?? w.__TAURI_INTERNALS__?.invoke ?? null;
};
export const isTauri=()=>!!invoke();
export const winAct=(act:'close'|'minimize'|'toggle_maximize')=>
  invoke()?.('plugin:window|'+act,{label:'main'});
export const startResize=(dir:string)=>
  invoke()?.('plugin:window|start_resize_dragging',{label:'main',value:dir});
