// 完成/停止/提问提示：提示音（WebAudio 合成，无音频文件）
// + 系统通知弹窗。三种音可区分（0.7.1）：
//   done    上行双音（880→1318，清亮收尾）
//   asking  三连短促（1046×2→1568，等你回答）
//   stopped 下行双音（659→440，低沉落下）
// 仅在窗口不在前台时弹系统通知，避免打扰正在看的人；
// 提示音由设置 prefs.notifyDone 总开关管（默认开）。
import type { SessionRunMark } from './runState';

let ctx: AudioContext | null = null;
const TONES: Record<SessionRunMark, { f: number; at: number; dur: number }[]> = {
  done: [
    { f: 880, at: 0, dur: 0.45 },
    { f: 1318, at: 0.14, dur: 0.5 },
  ],
  asking: [
    { f: 1046, at: 0, dur: 0.22 },
    { f: 1046, at: 0.24, dur: 0.22 },
    { f: 1568, at: 0.48, dur: 0.4 },
  ],
  stopped: [
    { f: 659, at: 0, dur: 0.35 },
    { f: 440, at: 0.16, dur: 0.5 },
  ],
};
export function chime(kind: SessionRunMark = 'done') {
  try {
    ctx ??= new AudioContext();
    void ctx.resume();
    const t0 = ctx.currentTime;
    for (const tone of TONES[kind]) {
      const o = ctx.createOscillator(); const g = ctx.createGain();
      o.type = 'sine'; o.frequency.value = tone.f;
      const start = t0 + tone.at;
      g.gain.setValueAtTime(0.0001, start);
      g.gain.exponentialRampToValueAtTime(0.12, start + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, start + tone.dur);
      o.connect(g).connect(ctx.destination);
      o.start(start); o.stop(start + tone.dur + 0.05);
    }
  } catch { /* 无音频设备不挡主链路 */ }
}
export function notifyDone(title: string, body: string) {
  chime('done');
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
