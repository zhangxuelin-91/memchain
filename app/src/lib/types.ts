// 忆链前端类型：与单文件 frontend/index.html 的数据结构对齐（Session/Message/MemoryNode），
// UI 枚举（节点 9 类、权限三档、右栏页签、设置六项）源自单文件对应实现。
export interface Message {
  role: 'user' | 'assistant'; text: string; meta?: string;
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
  workPath?: string;
  messages: Message[]; nodes: MemoryNode[];
  /** messages/nodes 是否已从 sidecar 拉过（列表接口不带内容，懒加载） */
  loaded?: boolean;
}

/** GET /api/health（sidecar 实际返回字段，core=Rust 记忆引擎是否可用） */
export interface Health {
  ok: boolean; version: string; core: boolean;
  app?: string; codeVersion?: string; channel?: string;
  mail?: boolean; workspace?: string;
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
  view: '👁 仅可查看 ∧',
  workspace: '🛡 工作区内修改 ∧',
  full: 'ⓘ 完全权限 ∧',
};
export const PERMISSION_DESC: Record<PermissionMode, string> = {
  view: '只读，不执行任何写操作',
  workspace: '只能改工作区内文件，敏感操作先询问',
  full: '可读写任意文件、执行命令，不再逐项询问',
};

/** 右栏页签：只留 记忆/文件/预览/轨迹/任务（单文件 v34） */
export type RightTab = 'memory' | 'files' | 'preview' | 'trajectory' | 'tasks';
export const RIGHT_TABS: { id: RightTab; label: string }[] = [
  { id: 'memory', label: '⛓ 记忆' },
  { id: 'files', label: '文件' },
  { id: 'preview', label: '预览' },
  { id: 'trajectory', label: '轨迹' },
  { id: 'tasks', label: '任务' },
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
  providerId?: string; model?: string;
}
export type EffortLevel = 'low' | 'medium' | 'high';

/** slot「providerId / model」→ 模型名（顶栏/输入框显示口径，单文件同） */
export function slotModelName(slot: string | null | undefined): string {
  if (!slot) return '未接入模型';
  const i = slot.indexOf(' / ');
  return i < 0 ? slot : slot.slice(i + 3);
}
