// 目标任务分布（仿 DSH）：不是每个对话都有最终目标条。
// 只有项目型需求（做一个小游戏/开发应用/写报告…）或手动设了目标，
// 才按需求拆成一串可展开的任务，最后一项是完成最终目标并验收。
// 普通问答/闲聊不出现目标条，不打扰。

export interface GoalTask {
  id: string;
  title: string;
  detail: string;
  /** 最后一项：完成最终目标 */
  final?: boolean;
}

const PROJECT_VERB =
  /(做|开发|制作|搭建|实现|写|建|设计|完成|搞|弄|创建|生成|做一个|开发一个)/;
const PROJECT_OBJECT =
  /(小游戏|游戏|应用|app|网站|网页|小程序|程序|软件|系统|工具|脚本|报告|文档|ppt|演示|方案|项目|机器人|插件|页面|界面|题库|社区|平台|模型|知识库)/i;
const EXPLICIT = /(最终目标|目标是|我要做|我想做|帮我做|帮我开发|帮我写|帮我建|帮我设计)/;

/** 是否项目型需求：有明确做东西的动词+对象，或明说目标 */
export function isProjectDemand(raw: string): boolean {
  const t = (raw ?? '').split(/\n\n(?=【(?:附件|引用|图片附件)：)/)[0].trim();
  if (!t || t.startsWith('/') || t.length < 6) return false;
  if (/^(你好|您好|hi|hello|在吗|谢谢|好的|嗯|哦)[。！!？?~～\s]*$/i.test(t)) return false;
  if (EXPLICIT.test(t) && PROJECT_OBJECT.test(t)) return true;
  return PROJECT_VERB.test(t) && PROJECT_OBJECT.test(t);
}

/** 从对话里找第一条项目型需求（没有返回空，目标条不出现） */
export function findProjectDemand(texts: string[]): string {
  for (const t of texts) if (isProjectDemand(t)) return t;
  return '';
}

type Kind = 'game' | 'app' | 'doc' | 'research' | 'generic';
function kindOf(t: string): Kind {
  if (/(小游戏|游戏)/.test(t)) return 'game';
  if (/(报告|文档|ppt|演示|方案|论文|文章)/i.test(t)) return 'doc';
  if (/(调研|研究|分析|对比|查一下|了解一下)/.test(t)) return 'research';
  if (/(应用|app|网站|网页|小程序|程序|软件|系统|工具|脚本|机器人|插件|页面|题库|社区|平台)/i.test(t)) return 'app';
  return 'generic';
}

const STEPS: Record<Kind, [string, string][]> = {
  game: [
    ['定玩法与规则', '核心玩法、胜负条件、操作方式先说清，不边做边改规则'],
    ['搭游戏骨架', '场景、角色、主循环先跑起来，能玩再加料'],
    ['做关卡与数值', '难度曲线、奖励与惩罚，玩起来有反馈'],
    ['加美术与音效', '画面、动画、音效统一风格，不堆素材'],
    ['试玩调手感', '自己完整玩一遍，卡点和无聊处改掉'],
  ],
  app: [
    ['定需求与范围', '给谁用、解决什么、第一版只做哪些，先划边界'],
    ['设计界面与流程', '页面结构和操作流程先定，不边写边改布局'],
    ['搭骨架跑通主链路', '核心功能一条链先真能用，再补边角'],
    ['补齐功能与异常', '空状态、报错、断网都要有说法，不留死按钮'],
    ['真机/真环境验收', '按用户实际使用方式点一遍，问题改完再交付'],
  ],
  doc: [
    ['定大纲与口径', '结构、篇幅、给谁看先定，材料来源说清'],
    ['收集与核对材料', '数据和引用核对出处，不编造'],
    ['写初稿', '按大纲成文，先完整再润色'],
    ['排版与图表', '层级清楚、图表对齐，打印/投屏都好看'],
    ['通读校对', '错别字、数字、格式最后一遍过'],
  ],
  research: [
    ['定问题与范围', '到底要回答什么、边界在哪，先说清'],
    ['查资料找证据', '优先一手来源，结论带出处'],
    ['对比与分析', '选项摆开比优劣，不只夸一个'],
    ['给结论与建议', '明确推荐和理由，风险一并说'],
  ],
  generic: [
    ['拆解需求', '把要做的事拆成能逐个完成的小步'],
    ['逐个推进', '按顺序做完一步勾一步，不跳步'],
    ['检查与修正', '对照需求自检，缺的补、错的改'],
  ],
};

/** 按需求拆任务分布：步骤任务 + 最后一项完成最终目标 */
export function decomposeGoal(goal: string, demand = ''): GoalTask[] {
  const g = goal.trim();
  if (!g) return [];
  const steps = STEPS[kindOf(`${demand} ${g}`)];
  return [
    ...steps.map(([title, detail], i) => ({
      id: `step-${i}`, title, detail,
    })),
    {
      id: 'final',
      title: `完成最终目标：${g}`,
      detail: '前面任务全部完成后，验收交付物是否真正达成目标',
      final: true,
    },
  ];
}
