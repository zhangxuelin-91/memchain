// 使用领域目录（与 Rust memchain-knowledge DOMAINS 同步；
// 条目真源在 Rust 知识包，前端只存用户多选领域 id，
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
  { id: 'law', name: '法律常识', desc: '合同、劳动、消费与维权常识' },
  { id: 'health', name: '医学健康常识', desc: '常见症状、用药、体检与急救常识' },
  { id: 'finance', name: '金融理财', desc: '储蓄、保险、投资与防诈骗' },
  { id: 'history', name: '历史地理', desc: '中外历史脉络与地理判读' },
];

export const MAX_DOMAINS = 8;

export const isDomainId = (id: string): boolean =>
  DOMAINS.some((d) => d.id === id);

export const domainName = (id: string): string =>
  DOMAINS.find((d) => d.id === id)?.name ?? id;

/** 清洗持久化选择：只留合法 id、去重、最多 8 个 */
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

/** 角色：打开软件可选，绑定专用知识库领域（与 Rust ROLES 同步） */
export interface RoleInfo { id: string; name: string; desc: string; domains: string[] }
export const ROLES: RoleInfo[] = [
  { id: 'general', name: '通用推理', desc: '不预设行业，按问题本身拆解推导', domains: [] },
  { id: 'fullstack', name: '全栈工程师', desc: '前后端、接口、部署一手包办', domains: ['coding', 'ops'] },
  { id: 'debugger', name: '排障高手', desc: '定位 bug、看日志、给最小修复', domains: ['coding'] },
  { id: 'ctf-player', name: 'CTF 选手', desc: 'Web/Pwn/Crypto 全方向拿 flag', domains: ['ctf', 'security', 'coding', 'ops'] },
  { id: 'crypto-hunter', name: 'Crypto 猎手', desc: 'RSA、格、椭圆曲线专项', domains: ['ctf'] },
  { id: 'pentester', name: '渗透工程师', desc: '授权测试、漏洞验证与报告', domains: ['security', 'ctf', 'ops', 'coding'] },
  { id: 'defender', name: '安全防御者', desc: '加固、监测、应急响应', domains: ['security', 'ops'] },
  { id: 'data-analyst', name: '数据分析师', desc: 'SQL、指标、归因与可视化', domains: ['data'] },
  { id: 'ml-engineer', name: '机器学习工程师', desc: '建模、特征、评估与上线', domains: ['data', 'ai'] },
  { id: 'ai-engineer', name: 'AI 应用工程师', desc: 'RAG、Agent、提示词工程', domains: ['ai', 'coding'] },
  { id: 'prompt-smith', name: '提示词工匠', desc: '把需求磨成可复用提示词', domains: ['ai', 'writing'] },
  { id: 'product-designer', name: '产品设计师', desc: '交互、视觉、体验走查', domains: ['design'] },
  { id: 'growth', name: '增长运营', desc: '漏斗、留存、实验设计', domains: ['design', 'business'] },
  { id: 'writer', name: '写作助理', desc: '公文、报告、PPT 大纲', domains: ['writing'] },
  { id: 'exam-coach', name: '备考教练', desc: '计划、刷题、错题复盘', domains: ['study'] },
  { id: 'tutor', name: '学科导师', desc: '讲清概念、带练例题', domains: ['study'] },
  { id: 'founder', name: '创业顾问', desc: '定位、定价、现金流', domains: ['business'] },
  { id: 'embedded', name: '嵌入式工程师', desc: '单片机、驱动、调试', domains: ['hardware', 'coding'] },
  { id: 'hardware-maker', name: '硬件创客', desc: '电路、选型、打样', domains: ['hardware'] },
  { id: 'sre', name: '运维工程师', desc: 'Linux、容器、监控告警', domains: ['ops'] },
  { id: 'creator', name: '自媒体创作者', desc: '选题、脚本、标题封面', domains: ['media', 'writing'] },
];
export const roleById = (id: string | null): RoleInfo | undefined =>
  ROLES.find((r) => r.id === id);
