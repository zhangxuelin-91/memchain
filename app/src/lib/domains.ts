// 使用领域目录（与 Rust memchain-knowledge DOMAINS 同步；
// 条目真源在 Rust 知识包，前端只存用户选的 2 个领域 id，
// 发送时随请求带给 core 做知识检索注入）。
export interface DomainInfo {
  id: string;
  name: string;
  desc: string;
}

export const DOMAINS: DomainInfo[] = [
  { id: 'coding', name: '编程开发', desc: '写代码、调 bug、架构与工程化' },
  { id: 'ctf', name: 'CTF 攻防', desc: 'Web/Pwn/Crypto/逆向，拿 flag' },
  { id: 'security', name: '网络安全', desc: '渗透、防御、应急与合规' },
  { id: 'data', name: '数据分析', desc: 'SQL、统计、可视化与指标' },
  { id: 'ai', name: 'AI 与大模型', desc: '提示词、RAG、Agent 与微调' },
  { id: 'design', name: '产品设计', desc: '交互、视觉、体验与增长' },
  { id: 'writing', name: '写作办公', desc: '公文、报告、PPT 与沟通' },
  { id: 'study', name: '学习考试', desc: '备考、记忆法与学科辅导' },
  { id: 'business', name: '商业运营', desc: '创业、营销、财务与管理' },
  { id: 'hardware', name: '硬件嵌入式', desc: '单片机、电路、物联网' },
  { id: 'ops', name: '运维云计算', desc: 'Linux、容器、网络与监控' },
  { id: 'media', name: '自媒体创作', desc: '短视频、文案、账号运营' },
];

export const MAX_DOMAINS = 2;

export const isDomainId = (id: string): boolean =>
  DOMAINS.some((d) => d.id === id);

export const domainName = (id: string): string =>
  DOMAINS.find((d) => d.id === id)?.name ?? id;

/** 清洗持久化选择：只留合法 id、去重、最多 2 个 */
export function sanitizeDomains(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const v of raw) {
    const id = String(v);
    if (isDomainId(id) && !out.includes(id)) out.push(id);
    if (out.length >= MAX_DOMAINS) break;
  }
  return out;
}
