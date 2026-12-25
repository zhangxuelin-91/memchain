// 目标任务分布（仿 DSH）：不是每个对话都有最终目标条。
// 只有非常复杂、多阶段的需求才自动设目标并拆任务分布；
// 普通问答、单步任务、简单文档/脚本/页面都不出现分布，不打扰。
// 手动设的简单目标只显示目标本身，不强行拆成一串任务。

export interface GoalTask {
  id: string;
  title: string;
  detail: string;
  /** 最后一项：完成最终目标 */
  final?: boolean;
}

/** 本身就是多阶段工程的交付物（做出来天然要分阶段推进） */
const SUBSTANTIAL_OBJECT =
  /(小游戏|游戏|应用|app|网站|小程序|软件|系统|机器人|社区|平台|题库)/i;
/** 可能一步做完的交付物：没有足够复杂信号时不拆分布 */
const LIGHT_OBJECT =
  /(工具|脚本|程序|页面|界面|插件|模型|知识库|报告|文档|ppt|演示|方案|论文|文章)/i;
const CREATE_INTENT =
  /(我要|我想|我们要|咱们|帮我|请帮我|麻烦你|给我|需要你|你来)?\s*(做|开发|制作|搭建|实现|创建|建|设计|写|完成|搞|弄)/;
const EXPLICIT_PLAN =
  /(拆成.{0,8}任务|任务分布|分步骤|分阶段|项目计划|长期项目|完整项目|最终目标)/;
/** 复杂信号：功能面、约束面、推进面各自出现才算数，避免一个词误触发 */
const COMPLEX_SIGNALS: RegExp[] = [
  /(登录|注册|权限|多用户|后台管理|数据库|支付|聊天|搜索|同步|导入|导出|统计|排行榜|存档|关卡|动画|音效|前端|后端|接口|api|部署|上线|验收|测试)/i,
  /(要求|需要|必须|支持|包含|包括|功能|流程|规则|限制|约束|目标|交付|章节|图表|引用|数据|对比|调研)/,
  /(同时|还要|并且|以及|另外|第一|第二|第三|先.+再|分[一二三四五六七八九十\d]+步)/,
];

function cleanDemand(raw: string): string {
  return (raw ?? '').split(/\n\n(?=【(?:附件|引用|图片附件)：)/)[0].trim();
}

function signalCount(t: string): number {
  let n = COMPLEX_SIGNALS.filter((re) => re.test(t)).length;
  // 枚举多个并列项（、/；/多个逗号分句）是范围大的信号
  const separators = (t.match(/[、；;]/g) ?? []).length
    + Math.max(0, (t.match(/[，,]/g) ?? []).length - 1);
  if (separators >= 2) n += 1;
  if (t.length >= 70) n += 1;
  if (t.length >= 140) n += 1;
  return n;
}

/**
 * 是否非常复杂、值得拆任务分布的需求。
 * 例：1+1等于、写个函数、做个简单页面、整理一份文档 → 否；
 * 做小游戏/开发题库网站 → 是（本身多阶段）；
 * 详细多约束的报告/系统/工具 → 是。
 */
export function isComplexDemand(raw: string): boolean {
  const t = cleanDemand(raw);
  if (!t || t.startsWith('/') || t.length < 6) return false;
  if (/^(你好|您好|hi|hello|在吗|谢谢|好的|嗯|哦)[。！!？?~～\s]*$/i.test(t)) return false;
  // 明说要拆任务/分阶段/最终目标，且不是一句简单问答
  if (EXPLICIT_PLAN.test(t) && t.length >= 12
    && !/^(最终目标[:：]?\s*)?[\d\s+\-*/x×÷=等于几多少？?。]+$/i.test(t)) return true;
  // 提问式（怎么做/是什么）不是要动手做的需求，除非明说帮我/我要
  const asking = /(怎么|如何|为什么|是什么|什么是|能不能|可以吗)/.test(t)
    && !/(帮我|我要|我想|请帮我|麻烦你)/.test(t);
  if (asking) return false;
  if (!CREATE_INTENT.test(t)) return false;
  const signals = signalCount(t);
  if (SUBSTANTIAL_OBJECT.test(t)) {
    // 明说简单/一页/小工具式的一次性东西，要有复杂信号才拆
    if (/(简单|一页|单页|小工具|小页面|练手|demo|演示一下)/i.test(t)) {
      return signals >= 2;
    }
    return true;
  }
  if (LIGHT_OBJECT.test(t)) return signals >= 3;
  // 没点名交付物：长且多约束才算复杂工程
  return t.length >= 100 && signals >= 3;
}

/** 兼容旧调用名：语义已收紧为「非常复杂才拆分布」 */
export const isProjectDemand = isComplexDemand;

/** 从对话里找第一条非常复杂的需求（没有返回空，目标条不出现） */
export function findComplexDemand(texts: string[]): string {
  for (const t of texts) if (isComplexDemand(t)) return t;
  return '';
}
export const findProjectDemand = findComplexDemand;

const normalize = (s: string) => s
  .replace(/…$/, '')
  .replace(/[\s，。；;：:、！!？?「」『』（）()【】\[\]"'“”‘’]/g, '')
  .toLowerCase();

/** 目标是否派生自这条需求（自动目标是需求首句截断，归一后应被包含） */
export function goalMatchesDemand(goal: string, demand: string): boolean {
  const g = normalize(goal);
  const d = normalize(cleanDemand(demand));
  if (!g || !d) return false;
  return d.includes(g) || g.includes(d);
}

/**
 * 是否显示任务分布：
 * - 自动目标：必须是复杂需求派生的，且目标与该需求对得上
 *   （旧版给 1+1 这类简单任务落库的自动目标、或后来话题转复杂，
 *    都不再把分布硬套到简单目标上）；
 * - 手动目标：目标本身或其来源需求足够复杂才拆，简单目标只显示本身。
 */
export function shouldShowGoalPlan(
  goal: string, goalAuto: boolean, userTexts: string[],
): boolean {
  const g = (goal ?? '').trim();
  if (!g) return false;
  const demand = findComplexDemand(userTexts);
  if (goalAuto) return !!demand && goalMatchesDemand(g, demand);
  return isComplexDemand(g) || (!!demand && goalMatchesDemand(g, demand));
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

/** 按需求拆任务分布：步骤任务 + 最后一项完成最终目标。
 *  简单目标/需求直接返回空，任何调用方都不能强行分布。 */
export function decomposeGoal(goal: string, demand = ''): GoalTask[] {
  const g = goal.trim();
  if (!g) return [];
  if (!isComplexDemand(demand) && !isComplexDemand(g)) return [];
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
