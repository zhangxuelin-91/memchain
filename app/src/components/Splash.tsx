// 开屏动画：粒子聚合 → M 图标慢旋带动轨道节点/光环 → 粒子扩散淡出。
// 加载期间显示（App 控制最短时长与退出时机）；reduced-motion 时静态。
import { useEffect, useRef } from 'react';
import memchainIcon from '../assets/memchain-icon.png';

export default function Splash(p: { leaving: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const leaveRef = useRef(false);
  leaveRef.current = p.leaving;
  useEffect(() => {
    const cv = ref.current; if (!cv) return;
    const ctx = cv.getContext('2d'); if (!ctx) return;
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    let raf = 0; const t0 = performance.now(); let leaveAt = 0;
    const N = reduced ? 0 : 150;
    const parts = Array.from({ length: N }, (_, i) => {
      const a = (i / N) * Math.PI * 2;
      return { a, r: 150 + (i % 5) * 26, s: 0.6 + (i % 7) * 0.35,
        x: 0, y: 0, vx: 0, vy: 0, init: false };
    });
    const draw = (now: number) => {
      const dpr = Math.min(2, devicePixelRatio || 1);
      const w = cv.clientWidth, h = cv.clientHeight;
      // 画布像素宽高取整后比较：w*dpr 非整数时旧写法每帧
      // 都判定尺寸变了、重置画布（清空重绘=白色闪烁+卡顿）
      const pw = Math.round(w * dpr), ph = Math.round(h * dpr);
      if (cv.width !== pw || cv.height !== ph) {
        cv.width = pw; cv.height = ph;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      const cx = w / 2, cy = h / 2 - 30;
      const t = (now - t0) / 1000;
      if (leaveRef.current && !leaveAt) leaveAt = now;
      const lt = leaveAt ? (now - leaveAt) / 1000 : 0;
      const dark = document.documentElement.dataset.theme === 'dark';
      const ink = dark ? '255,255,255' : '17,17,17';
      const pink = '240,140,120'; // 与顶部进度条同色光影
      parts.forEach((q, i) => {
        if (!q.init) { // 从四周散布出生，向轨道聚合
          const a = Math.random() * Math.PI * 2, d = Math.max(w, h) * 0.55;
          q.x = cx + Math.cos(a) * d; q.y = cy + Math.sin(a) * d; q.init = true;
        }
        // 目标点随 M 慢旋同角速度转动（带动元素）
        const ang = q.a + t * 0.35;
        const tx = cx + Math.cos(ang) * q.r, ty = cy + Math.sin(ang) * q.r * 0.62;
        if (lt > 0) { // 扩散：沿径向飞出并淡出
          q.vx += (q.x - cx) * 0.012; q.vy += (q.y - cy) * 0.012;
          q.x += q.vx; q.y += q.vy;
        } else {
          q.x += (tx - q.x) * 0.045; q.y += (ty - q.y) * 0.045;
        }
        const alpha = Math.max(0, Math.min(0.75, t * 0.9) - lt * 1.6);
        ctx.beginPath(); ctx.arc(q.x, q.y, q.s * 2, 0, 7);
        ctx.fillStyle = `rgba(${i % 3 === 0 ? pink : ink},${alpha})`; ctx.fill();
      });
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, []);
  return (
    <div className={`splash${p.leaving ? ' leaving' : ''}`} role="status" aria-label="忆链加载中">
      <canvas ref={ref} className="splash-canvas" />
      <div className="splash-orbit" aria-hidden>
        <span className="splash-node n1" /><span className="splash-node n2" />
        <span className="splash-node n3" /><span className="splash-node n4" />
        <span className="splash-node n5" /><span className="splash-node n6" />
      </div>
      <img className="splash-m" src={memchainIcon} alt="" />
      <div className="splash-name">忆链 MemChain</div>
      <div className="splash-sub">换模型，不换记忆</div>
      <div className="splash-bar" aria-hidden><i /></div>
    </div>
  );
}
