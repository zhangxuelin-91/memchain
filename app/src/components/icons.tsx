// 黑白单色图标（currentColor 线性 SVG，0.3.26 图标黑白口径）：
// 不用彩色 emoji，昼夜主题下都跟随文字色。
const P = {
  fill: 'none', stroke: 'currentColor', strokeWidth: 1.8,
  strokeLinecap: 'round', strokeLinejoin: 'round',
} as const;

export const IconTeam = (
  <svg viewBox="0 0 24 24" width="15" height="15" {...P}>
    <circle cx="9" cy="8" r="3.2" /><path d="M3.5 19c.8-3 2.8-4.5 5.5-4.5S13.7 16 14.5 19" />
    <circle cx="17" cy="9" r="2.6" /><path d="M16.5 14.6c2 .2 3.4 1.6 4 4.4" />
  </svg>
);
export const IconPlugin = (
  <svg viewBox="0 0 24 24" width="15" height="15" {...P}>
    <path d="M9 3.5v3a2.5 2.5 0 0 0 5 0v-3h6.5v6.5h-3a2.5 2.5 0 0 0 0 5h3v5.5H9v-3a2.5 2.5 0 0 0-5 0v3H3.5V9.5h3a2.5 2.5 0 0 0 0-5h-3V3.5H9z"
      transform="translate(0.5 0) scale(0.96)" />
  </svg>
);
export const IconBot = (
  <svg viewBox="0 0 24 24" width="15" height="15" {...P}>
    <rect x="4" y="8" width="16" height="11" rx="3" />
    <path d="M12 8V4.5" /><circle cx="12" cy="3.5" r="1" fill="currentColor" stroke="none" />
    <circle cx="9" cy="13" r="1" fill="currentColor" stroke="none" />
    <circle cx="15" cy="13" r="1" fill="currentColor" stroke="none" />
    <path d="M9.5 16.5h5" />
  </svg>
);
export const IconGear = (
  <svg viewBox="0 0 24 24" width="16" height="16" {...P}>
    <circle cx="12" cy="12" r="3.2" />
    <path d="M12 2.8v3M12 18.2v3M2.8 12h3M18.2 12h3M5.5 5.5l2.1 2.1M16.4 16.4l2.1 2.1M18.5 5.5l-2.1 2.1M7.6 16.4l-2.1 2.1" />
  </svg>
);
export const IconChain = (
  <svg viewBox="0 0 24 24" width="17" height="17" {...P}>
    <path d="M10 14a4 4 0 0 0 6 0l3-3a4 4 0 1 0-5.7-5.7L11.5 7" />
    <path d="M14 10a4 4 0 0 0-6 0l-3 3a4 4 0 1 0 5.7 5.7l1.8-1.7" />
  </svg>
);
export const IconWand = (
  <svg viewBox="0 0 24 24" width="14" height="14" {...P}>
    <path d="M5 19 15.5 8.5" /><path d="M17 3l.7 1.8L19.5 5.5l-1.8.7L17 8l-.7-1.8L14.5 5.5l1.8-.7L17 3z" />
    <path d="M20.5 10l.4 1 1 .4-1 .4-.4 1-.4-1-1-.4 1-.4.4-1z" />
  </svg>
);
