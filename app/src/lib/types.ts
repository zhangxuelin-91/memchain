// 忆链前端类型：与单文件 frontend/index.html 的数据结构对齐（Session/Message/MemoryNode），
// UI 枚举（节点 9 类、权限三档、右栏页签、设置六项）源自单文件对应实现。
export interface Message {
  role: 'user' | 'assistant'; text: string; meta?: string;
  /** 本条 token 用量（0.4.60）：模型 usage 真值或本地估算（estimated 标注） */
  usage?: { prompt: number; reply: number; total: number; estimated: boolean };
  /** 思索/工具流程（0.4.95）：实时计时+事件流，本地展示 */
  trace?: { startedAt: number; endedAt?: number;
    events: { kind: string; text: string; at: number; key?: boolean;
      /** 发出该事件的路名（去重键/诊断归属） */
      agent?: string;
      /** 同文剪枝/汇总模板合并计数（>1 界面显 ×N） */
      count?: number; lastAt?: number;
      /** 过程播报结构化快照（kind='narration' 时有；对话与
       *  控制台同源渲染，历史播报文本逐条保留可回看） */
      narration?: import('./narration').NarrationSnapshot }[] };
  /** sidecar messages.created（毫秒），本地乐观插入时为 Date.now() */
  created?: number;
}

export interface MemoryNode {
  id: string; title: string; body: string; kind: string;
  tags: string[]; keys: string[]; score: number; layer: string;
  parent: string | null; created: number;
  /** 来源标注，如 TAG 因果链 / RAG 语义召回（单文件 renderMemory 使用） */
  source?: string;
  /** 曾记错已纠正 → 红点徽标（单文件 v44 记错本） */
  mistake?: boolean;
}

export interface Session {
  id: string; title: string; parent: string | null; pinned: boolean;
  archived: boolean; created: number; updated: number; goal: string;
  /** 同级（同一 parent）拖拽排序号，后端 sort_order；缺省 0=未手动排序 */
  sortOrder?: number;
  workPath?: string;
  messages: Message[]; nodes: MemoryNode[];
  /** messages/nodes 是否已从 sidecar 拉过（列表接口不带内容，懒加载） */
  loaded?: boolean;
}

/** GET /api/health（sidecar 实际返回字段，core=Rust 记忆引擎是否可用） */
export interface Health {
  ok: boolean; version: string; core: boolean;
  app?: string; codeVersion?: string; shellVersion?: string; channel?: string;
  /** Rust core/代码版本（诊断 coreVersion 字段来源） */
  coreVersion?: string;
  mail?: boolean; workspace?: string;
  /** core 是否消费 chat 的 MCP/Skill scope（旧 core 无此字段，
   * 作用域开关在旧 core 上不生效，界面据此明说降级） */
  chatScope?: boolean;
  /** core 是否有 MCP 真工具环（tools/list+call+回注）与
   * 作用域后端强制（旧 core 无此字段，MCP 只注入名单） */
  chatTools?: boolean;
}

/** GET /api/providers 行（models 已由 api 客户端从 JSON 字符串解析；密钥只有尾号） */
export interface Provider {
  id: string; name: string; baseUrl: string;
  models: string[]; keyTail: string; custom: boolean;
}

/** GET /api/memory/slc：全局 SLC 分层占用（budgetTokens=1M 工作预算） */
export interface SlcStatus {
  layers: { layer: string; count: number; bytes: number }[];
  budgetTokens: number;
  prefetchSize?: number;
  prefetchHitRate?: number | null;
  /** 全库形态占用（1M 预算口径，旧 core 无此字段） */
  tokens?: number;
  utilizationPerMille?: number;
  overTokens?: number;
  shouldRebalance?: boolean;
}

/** 节点 9 类分色：单文件 KIND_COLOR（L5067），颜色变量见 styles/tokens.css */
export type NodeKind =
  | 'origin' | 'goal' | 'tag' | 'break' | 'rag'
  | 'intent' | 'hint' | 'mistake' | 'manual';

export const KIND_COLOR: Record<NodeKind, { c: string; label: string }> = {
  origin:  { c: '#0e9f8a', label: '起点' },
  goal:    { c: '#7c5cd6', label: '目标' },
  tag:     { c: '#2f6fed', label: 'TAG 关键点' },
  break:   { c: '#e8a100', label: '★ 突破点' },
  rag:     { c: '#8a94a6', label: 'RAG 语义点' },
  intent:  { c: '#c24fd0', label: 'Intent 方向' },
  hint:    { c: '#2ea44f', label: 'Hint 提示' },
  mistake: { c: '#d64545', label: '记错（已纠正）' },
  manual:  { c: '#6b7280', label: '手动/其他' },
};

/** kind 文案 → 9 类之一，与单文件 kindClass() 同口径 */
export function kindClass(node: Pick<MemoryNode, 'kind'>): NodeKind {
  const k = String(node.kind || '');
  if (k.includes('突破')) return 'break';
  if (k.includes('起点')) return 'origin';
  if (k.includes('目标')) return 'goal';
  if (k.includes('Intent')) return 'intent';
  if (k.includes('Hint')) return 'hint';
  if (k.includes('记错')) return 'mistake';
  if (k.includes('RAG')) return 'rag';
  if (k.includes('TAG')) return 'tag';
  return 'manual';
}

/** 权限三档：单文件 v37 权限菜单往上弹，完全权限需风险确认 */
export type PermissionMode = 'view' | 'workspace' | 'full';
export const PERMISSION_LABELS: Record<PermissionMode, string> = {
  view: '仅可查看',
  workspace: '工作区内修改',
  full: '完全权限',
};
export const PERMISSION_DESC: Record<PermissionMode, string> = {
  view: '只读，不执行任何写操作',
  workspace: '只能改工作区内文件，敏感操作先询问',
  full: '可读写任意文件、执行命令，不再逐项询问',
};

/** 右栏页签：记忆/文件/轨迹（预览/任务已去掉，文件=本对话交付产物） */
export type RightTab = 'memory' | 'files' | 'trajectory';
export const RIGHT_TABS: { id: RightTab; label: string }[] = [
  { id: 'memory', label: '记忆' },
  { id: 'files', label: '文件' },
  { id: 'trajectory', label: '轨迹' },
];

/** 设置六项左竖排：单文件 SET_SECTIONS（L2336） */
export type SettingsSection =
  | 'general' | 'models' | 'account' | 'permissions' | 'plugins' | 'about';
export const SETTINGS_SECTIONS: { id: SettingsSection; label: string }[] = [
  { id: 'general', label: '通用' },
  { id: 'models', label: '模型' },
  { id: 'account', label: '账号' },
  { id: 'permissions', label: '权限' },
  { id: 'plugins', label: '连接器' },
  { id: 'about', label: '关于' },
];

/**
 * Composer 模型选择（左模型 / 右推理强度，单文件 v23）。
 * id = sidecar slot「providerId / model」（/api/chat 的 slot 口径），
 * name = 模型名，provider = 提供商显示名。
 */
export interface ModelOption {
  id: string; name: string; provider?: string;
  providerId?: string; model?: string; sessionId?: string;
}
export type EffortLevel = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';

/** slot「providerId / model」→ 模型名（顶栏/输入框显示口径，单文件同） */
export function slotModelName(slot: string | null | undefined): string {
  if (!slot) return '未接入模型';
  const i = slot.indexOf(' / ');
  return i < 0 ? slot : slot.slice(i + 3);
}

/** 内置目录提供商（单文件 CATALOG_IDS，v22）：只显示已添加的，添加时从目录选 */
export const CATALOG_IDS = [
  'amazon-bedrock', 'ant-ling', 'anthropic', 'azure', 'baseten', 'cerebras',
  'cloudflare-ai-gateway', 'cloudflare-workers-ai', 'deepseek', 'fireworks',
  'github-copilot', 'google', 'google-vertex', 'groq', 'huggingface', 'kimi',
  'minimax', 'mistral', 'moonshot', 'openai', 'openrouter', 'qwen',
  'siliconflow', 'together', 'volcengine', 'xai', 'zhipu', 'nvidia',
] as const;

/**
 * sidecar 内置默认 API 地址（CATALOG_BASE 同口径，只读镜像）：
 * 不在此表里的目录提供商没有内置地址，保存时必须手填 API 地址，
 * 否则对话时 sidecar 会明确报「没有 API 地址」。
 */
export const CATALOG_BASE: Record<string, string> = {
  deepseek: 'https://api.deepseek.com/v1',
  openai: 'https://api.openai.com/v1',
  moonshot: 'https://api.moonshot.cn/v1',
  kimi: 'https://api.moonshot.cn/v1',
  zhipu: 'https://open.bigmodel.cn/api/paas/v4',
  glm: 'https://open.bigmodel.cn/api/paas/v4',
  qwen: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  dashscope: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  anthropic: 'https://api.anthropic.com/v1',
  ollama: 'http://127.0.0.1:11434/v1',
  siliconflow: 'https://api.siliconflow.cn/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  groq: 'https://api.groq.com/openai/v1',
  xai: 'https://api.x.ai/v1',
  google: 'https://generativelanguage.googleapis.com/v1beta/openai',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai',
  cerebras: 'https://api.cerebras.ai/v1',
  mistral: 'https://api.mistral.ai/v1',
  huggingface: 'https://router.huggingface.co/v1',
  together: 'https://api.together.xyz/v1',
  fireworks: 'https://api.fireworks.ai/inference/v1',
  nvidia: 'https://integrate.api.nvidia.com/v1',
};

/** GET /api/mail/config：发信通道状态（授权码永不回显） */
export interface MailConfig {
  configured: boolean; host: string; port: number;
  user: string; from: string; hint: string;
}

/** GET /api/plugins 行（manifest 不回传，只有已安装登记信息）。
 * category/source/scope/installDir 为落库字段：分类/来源筛选与
 * 作用域展示走它们，不靠前端硬编码目录猜；scope null = 全部对话。 */
export interface PluginInfo {
  name: string; version: string; enabled: boolean; installedAt: number;
  category: string; source: string;
  scope: string[] | null; installDir: string;
  /** 双面插件是否有界面（client）；列表回包可能不带此字段，
   * undefined = 未知，界面用 GET /api/plugins/:name/client 探测 */
  hasClient?: boolean;
}

/** /api/skills/detect|import 的 Skill（本机目录扫描结果） */
export interface SkillInfo {
  name: string; desc: string; path: string; source: string;
}

/** MCP 服务器配置（env 值回传时已打码 ••••尾号，保存时打码值不能回写） */
export interface McpServer {
  name: string; command: string; args: string[];
  env: Record<string, string>;
}

/** 多智能体配置：最多 3 个模型（主 + 两副），协作方式按任务自动（单文件 v32） */
export interface MultiConfig {
  enabled: boolean;
  /** slot「providerId / model」，空串 = 未选；[0] 是主智能体 */
  slots: [string, string, string];
  /** 商讨时长（分钟，1–120，默认 30）：商讨按情况进行不按轮数，
   * 到时或各方收敛（无新增分歧）提前停，主智能体汇总 */
  durationMin: number;
  /** 协作方式：auto=按任务自动（默认分工并行执行，明确商讨才商讨）；
   *  execute=主拆解后三智能体并行带工具执行再合并；
   *  discuss=副商讨挑刺、主裁决。旧配置缺省 auto。 */
  mode?: 'auto' | 'execute' | 'discuss';
  /** 人注入 Hint（每行一条）：发送时随请求入黑板，首轮
   * 全体路可见并必须吸收；空=不注入。旧配置缺省空。 */
  hint?: string;
  /** 输出 token 预算熔断（万 token，0=不限）：触顶停全部
   * 路用已有黑板交付。旧配置缺省 150（=150 万）。 */
  tokenBudgetWan?: number;
}

/** 团队协作状态（本机保存；房间本身在队长机 sidecar 内存里，重启即失效） */
export interface TeamState {
  role: 'captain' | 'member';
  code: string;
  /** 成员侧：队长机地址，如 http://192.168.1.5:17890 */
  captainUrl?: string;
  memberId?: string;
  /** 本人在团队里显示的昵称（资料事件同步给队友） */
  name?: string;
  members: string[];
  /** 上次同步到的事件序号（成员拉取增量用） */
  seq: number;
  updatedAt: number;
}

/** 左栏三个入口面板 */
export type SidePanel = 'team' | 'plugins' | 'multi';

/** 附件（Composer 选择/粘贴/拖拽）：文本类读入 content，图片类读入
 *  dataUrl，其余任意文件（zip/docx/exe…）kind=file，dataUrl 存
 *  base64，发送时落工作区 attachments/ 并把路径给模型用工具处理 */
export interface Attachment {
  id: string;
  name: string;
  size: number;
  /** 文件修改时间，附件判重用（同名同大小不同文件不误判） */
  mtime?: number;
  kind: 'text' | 'image' | 'file';
  /** 文本附件正文（截断后），发送时拼进消息并存入工作区 attachments/ */
  content?: string;
  truncated?: boolean;
  /** 图片 data URL，本轮随消息发给模型；发送时另存工作区
   *  attachments/，落库标记带 savedPath，刷新后按路径回读重显 */
  dataUrl?: string;
  /** 已存入工作区的相对路径（attachments/…），发送时填（图片/任意文件/文本） */
  savedPath?: string;
}

/** @ 引用候选：会话 / 记忆节点 / 工作区文件，插入文本形如 @会话：标题 */
export interface MentionItem {
  kind: 'session' | 'node' | 'file';
  /** 插入与匹配用的标签（会话标题/节点标题/文件相对路径） */
  label: string;
  /** session/node 的 id；file 的绝对路径 */
  ref: string;
  hint?: string;
}

export const MENTION_PREFIX: Record<MentionItem['kind'], string> = {
  session: '@会话：', node: '@记忆：', file: '@文件：',
};

/** 右栏文件页：/api/files/list 条目 */
export interface FileEntry {
  name: string; dir: boolean; size: number; mtime: number;
}
export interface FileList {
  path: string; workspace: string; mode: string; files: FileEntry[];
}

/** 自动化任务（core 调度器按 rule 到点触发提醒） */
export interface TaskItem {
  id: string; title: string; rule: string; enabled: boolean; createdAt: number;
  /** 规则是否被调度器识别（认不出永不触发，界面明说） */
  ruleOk?: boolean;
  /** 下次触发时刻（停用/认不出/一次性已过为 null） */
  nextRunAt?: number | null;
  /** 上次计划触发时刻 / 实际弹出时刻 */
  lastRunAt?: number; lastFiredAt?: number;
}

/** 自动化任务一次触发记录（core automation-fires） */
export interface TaskFire {
  id: string; taskId: string; title: string; rule: string;
  slotAt: number; firedAt: number;
}

/** 团队镜像快照：队长经 /api/team/push 发布的只读工作区镜像 */
export interface TeamSnapshotSession {
  id: string; title: string; goal: string; parent: string | null;
  updated: number;
  messages: { role: 'user' | 'assistant'; text: string; meta?: string }[];
  /** 任务对话附件本体（第3轮）：分配/改派/接管时随快照走，
   * 导入落回接收方工作区同 attachments/ 路径。旧版缺席。 */
  files?: { path: string; name: string; size: number; dataUrl: string }[];
  /** 太大没随快照走的附件名（明说，不假装已交接） */
  filesOmitted?: string[];
  nodes: {
    id: string; title: string; body: string; kind: string;
    tags: string[]; keys: string[]; score: number; layer: string;
    parent: string | null;
  }[];
}
export interface TeamSnapshot {
  kind: 'snapshot'; at: number; sessions: TeamSnapshotSession[];
}
/** GET /api/team/discover 局域网附近好友（lastSeen 已由 api 归一为毫秒） */
export interface TeamDiscoverPeer {
  id: string; name: string; address: string; port: number;
  version: string; lastSeen: number;
  /** 队长已开房时广播的房间码指纹：sha256(normalize 房间码)
   * hex 前 16 位；只填房间码查找加入时本机算同口径比对，
   * 明文房间码不进发现信标。旧核心/未开房缺席。 */
  roomHash?: string;
}

/** 左栏团队在场快照：TeamPanel 归约事件流后发布（localStorage +
 * 事件广播），Sidebar 只读渲染头像/在线点与分配子菜单，不自算事件。
 * lastSeen 为资料心跳时刻，Sidebar 按 35 秒窗口判在线（与
 * teamCollab.isOnline 同口径），快照过期自然变灰。 */
export interface TeamPresenceMember {
  id: string; name: string; lastSeen: number;
}
export interface TeamTaskPresence {
  taskId: string; assigneeId: string; assigneeName: string;
  assigneeLastSeen: number; status?: string;
}
export interface TeamSidebarState {
  role: 'captain' | 'member' | null; code?: string;
  myId: string;
  dissolved: boolean;
  members: TeamPresenceMember[];
  /** 本机团队任务对话 sessionId -> 指派在场信息 */
  taskSessions: Record<string, TeamTaskPresence>;
  updatedAt: number;
}
export const TEAM_SIDEBAR_KEY = 'memchain-team-sidebar';
export const TEAM_SIDEBAR_EVENT = 'memchain:team-sidebar';
/** Sidebar 右键分配成功后广播，TeamPanel 据此绑定任务->对话映射 */
export const TEAM_ASSIGN_EVENT = 'memchain:team-assign-session';

/** 好友直邀收件箱条目（core invite 真值，5 分钟过期） */
export interface TeamInvite {
  id: string; fromName: string; captainUrl: string; code: string;
  at: number; expiresAt: number;
  /** captainUrl 主机与邀请来源 IP 不一致（转邀/冒名）：
   * 界面警告、确认是队友发的再接受 */
  hostMismatch?: boolean;
}
export interface TeamEvent {
  seq: number; type: string; memberId?: string; at?: number;
  payload?: unknown;
}

/**
 * 多对话记忆共享组（单文件 v39 shareGroups；sidecar kv share-groups 为真源）。
 * kind='tree' 为整棵树共享：rootId 是根对话，成员按 parent 链动态
 * 展开（members 只是建组时快照），之后新建的子/孙对话自动加入；
 * 普通 Ctrl+G 组无 kind，按 members 快照。
 */
export interface ShareGroup {
  id: string; name: string; members: string[]; created: number;
  kind?: 'tree'; rootId?: string | null;
}

/**
 * 本机偏好（单文件 DB.settings 对应行）：sendKey 真生效于输入框；
 * 其余为本机保存的设置项，与单文件同口径（保存即提示下一次请求生效），
 * 后端未逐项强制的在 docs/react-default.md 明说，不冒充已生效。
 */
export interface AppPrefs {
  language: 'zh-CN' | 'en';
  sendKey: 'enter' | 'ctrl-enter';
  sessionLogUpload: boolean;
  telemetry: 'feedback' | 'disabled';
  approval: 'ask' | 'never';
  parallelCap: number;
  maxSteps: number;
  shellTimeoutSec: number;
  webSearchEnabled: boolean;
  webSearchProvider: string;
  memoryWrite: boolean;
  slcThreshold: number;
  memoryPrefetch: boolean;
  memoryRecycle: 'rag-first' | 'oldest-first';
  /** 实验性插件开关（插件全页）：语音输入入口显隐 / 插件发现索引 */
  voiceInput: boolean;
  pluginIndex: boolean;
  notifyDone: boolean;
  /** 语音朗读（0.4.60）：总开关/回复完成自动朗读/系统音色/语速/音调 */
  readAloud: boolean;
  autoReadReply: boolean;
  ttsVoice: string;
  ttsRate: number;
  ttsPitch: number;
}
export const DEFAULT_PREFS: AppPrefs = {
  language: 'zh-CN', sendKey: 'enter', sessionLogUpload: false,
  telemetry: 'feedback', approval: 'ask', parallelCap: 4, maxSteps: 50,
  shellTimeoutSec: 120, webSearchEnabled: false, webSearchProvider: 'deepseek',
  memoryWrite: true, slcThreshold: 80, memoryPrefetch: true,
  memoryRecycle: 'rag-first', voiceInput: true, pluginIndex: true, notifyDone: true,
  readAloud: true, autoReadReply: false, ttsVoice: '', ttsRate: 1, ttsPitch: 1,
};
