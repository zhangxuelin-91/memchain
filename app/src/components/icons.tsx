// 黑白单色图标（currentColor 线性 SVG，0.3.26 图标黑白口径）：
// 不用彩色 emoji，昼夜主题下都跟随文字色。
const P = {
  fill: 'none', stroke: 'currentColor', strokeWidth: 1.8,
  strokeLinecap: 'round', strokeLinejoin: 'round',
} as const;

export const IconUser = (
  <svg viewBox="0 0 24 24" width="16" height="16" {...P}>
    <circle cx="12" cy="8" r="3.6" /><path d="M5 20c1-3.6 3.6-5.4 7-5.4s6 1.8 7 5.4" />
  </svg>
);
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

// 切默认补齐：原字形图标（▶▼☆◐⛓◆⌕⇅✎⧉↗▦）统一换黑白线性 SVG，
// 昼夜都跟随 currentColor，不再靠字体字形渲染（各平台字形不一致）。
const mk = (size: number, body: React.ReactNode) => (
  <svg viewBox="0 0 24 24" width={size} height={size} {...P} aria-hidden="true">{body}</svg>
);
export const IconChevronR = mk(12, <path d="M9 5l7 7-7 7" />);
export const IconChevronD = mk(12, <path d="M5 9l7 7 7-7" />);
export const IconChevronL = mk(14, <path d="M15 5l-7 7 7 7" />);
export const IconStar = mk(13, <path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8L3.5 9.7l5.9-.9z" />);
export const IconTheme = mk(17, <><circle cx="12" cy="12" r="8.5" /><path d="M12 3.5v17a8.5 8.5 0 0 0 0-17z" fill="currentColor" stroke="none" /></>);
export const IconEdit = mk(14, <><path d="M4 20h4L19.5 8.5a2.1 2.1 0 0 0-3-3L5 17z" /><path d="M13.5 6.5l3 3" /></>);
export const IconCopy = mk(14, <><rect x="9" y="9" width="11" height="11" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></>);
export const IconExternal = mk(14, <><path d="M14 4h6v6" /><path d="M20 4L10 14" /><path d="M20 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h5" /></>);
export const IconTable = mk(14, <><rect x="3.5" y="4.5" width="17" height="15" rx="2" /><path d="M3.5 10h17M9.5 10v9.5M15.5 10v9.5" /></>);
export const IconScope = mk(14, <><circle cx="12" cy="12" r="8.5" /><circle cx="12" cy="12" r="3" /></>);
export const IconFolder = mk(14, <path d="M3.5 7a2 2 0 0 1 2-2h4l2 2.5h7a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z" />);
export const IconSearch = mk(14, <><circle cx="11" cy="11" r="6.5" /><path d="M16 16l5 5" /></>);
export const IconSort = mk(14, <><path d="M7 4v13M4 14l3 3 3-3" /><path d="M17 20V7M14 10l3-3 3 3" /></>);
export const IconTrash = mk(14, <><path d="M4 7h16M9 7V4h6v3M6.5 7l1 13h9l1-13" /><path d="M10 11v6M14 11v6" /></>);
export const IconArchive = mk(14, <><rect x="3.5" y="4.5" width="17" height="4.5" rx="1" /><path d="M5.5 9v9.5a1 1 0 0 0 1 1h11a1 1 0 0 0 1-1V9M10 13.5h4" /></>);
export const IconFile = mk(14, <><path d="M6 3.5h8L19 8v12.5H6z" /><path d="M14 3.5V8h5" /></>);
export const IconChild = mk(14, <><circle cx="6" cy="5" r="2.2" /><circle cx="6" cy="19" r="2.2" /><circle cx="18" cy="12" r="2.2" /><path d="M6 7.2v9.6M6 12h6a3.5 3.5 0 0 1 3.5 3.5" transform="translate(0 -3.5)" /></>);
export const IconShare = mk(14, <><circle cx="6" cy="12" r="2.6" /><circle cx="17.5" cy="5.5" r="2.6" /><circle cx="17.5" cy="18.5" r="2.6" /><path d="M8.3 10.8l6.9-4M8.3 13.2l6.9 4" /></>);
// 插件双面 UI / profile：打开界面、关闭、重载、上移、层叠（profile）
export const IconLayout = mk(14, <><rect x="3.5" y="4.5" width="17" height="15" rx="2" /><path d="M3.5 9h17M9 9v10.5" /></>);
export const IconClose = mk(14, <path d="M6 6l12 12M18 6L6 18" />);
export const IconRefresh = mk(14, <><path d="M20 12a8 8 0 1 1-2.3-5.6" /><path d="M20 3.5V8h-4.5" /></>);
export const IconChevronU = mk(12, <path d="M5 15l7-7 7 7" />);
export const IconLayers = mk(15, <><path d="M12 3.5 21 8l-9 4.5L3 8z" /><path d="M3.5 12.5 12 16.7l8.5-4.2" /><path d="M3.5 16.8 12 21l8.5-4.2" /></>);
export const IconMenu = mk(17, <path d="M4 7h16M4 12h16M4 17h16" />);
// 对话气泡（Avery 图2：圆气泡 + 三个点，左栏图标栏顶部，单击出对话列表）
// 0.3.95 对话气泡重绘：旧版圆弧+尖尾在小尺寸下畸形失真，
// 改对称圆角矩形气泡+左下小尾，三点居中，24 网格内留边。
export const IconChatBubble = mk(20, <>
  <path d="M20 4.5H4a1.5 1.5 0 0 0-1.5 1.5v9A1.5 1.5 0 0 0 4 16.5h3.2L4.6 20.4a.6.6 0 0 0 .9.7l4.2-4.6H20a1.5 1.5 0 0 0 1.5-1.5V6A1.5 1.5 0 0 0 20 4.5z" />
  <circle cx="8" cy="10.5" r="1.1" fill="currentColor" stroke="none" />
  <circle cx="12" cy="10.5" r="1.1" fill="currentColor" stroke="none" />
  <circle cx="16" cy="10.5" r="1.1" fill="currentColor" stroke="none" />
</>);
export const IconCheck = mk(13, <path d="M4.5 12.5 9.5 17.5 19.5 6.5" />);
export const IconClock = mk(14, <><circle cx="12" cy="12" r="8.5" /><path d="M12 7.5V12l3 2" /></>);
export const IconMic = mk(14, <><rect x="9" y="3" width="6" height="11" rx="3" /><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21M8.5 21h7" /></>);
export const IconShield = mk(14, <><path d="M12 3.5 5 6v5.5c0 4.5 3 7.6 7 9 4-1.4 7-4.5 7-9V6z" /><path d="m9 11.8 2.2 2.2L15.5 9.5" /></>);
