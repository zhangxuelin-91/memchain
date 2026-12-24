// 完成提示：提示音（WebAudio 合成，无音频文件）+ 系统通知弹窗。
// 仅在窗口不在前台或生成较久时弹系统通知，避免打扰正在看的人。
let ctx: AudioContext | null = null;
export function chime() {
  try {
    ctx ??= new AudioContext();
    void ctx.resume();
    const t0 = ctx.currentTime;
    [880, 1318].forEach((f, i) => {
      const o = ctx!.createOscillator(); const g = ctx!.createGain();
      o.type = 'sine'; o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t0 + i * 0.14);
      g.gain.exponentialRampToValueAtTime(0.12, t0 + i * 0.14 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + i * 0.14 + 0.45);
      o.connect(g).connect(ctx!.destination);
      o.start(t0 + i * 0.14); o.stop(t0 + i * 0.14 + 0.5);
    });
  } catch { /* 无音频设备不挡主链路 */ }
}
export function notifyDone(title: string, body: string) {
  chime();
  try {
    if (document.visibilityState === 'visible' && document.hasFocus()) return;
    if ('Notification' in window && Notification.permission === 'granted') {
      new Notification(title, { body: body.slice(0, 120) });
    }
  } catch { /* 通知不可用就算了 */ }
}
export function askNotifyPermission() {
  try {
    if ('Notification' in window && Notification.permission === 'default') {
      void Notification.requestPermission();
    }
  } catch { /* ignore */ }
}
