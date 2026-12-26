// 推理等级滑杆五档 → 当前模型实际发送参数的人话标注。
// 与 Rust 侧 crates/memchain-model/src/effort.rs 是同一张
// 映射表（后端是线缆权威，本文件只负责界面明说）：厂商只有
// 三/四档时标注钳制同档，模型不支持时明说不发参数，
// 未收录上游标注透传未验证——不让滑杆装支持。
import type { EffortLevel } from './types';

const IDX: Record<EffortLevel, number> = {
  minimal: 0, low: 1, medium: 2, high: 3, xhigh: 4,
};
const BUDGETS = [128, 1024, 4096, 16384, 32768];
const ANTHROPIC_BUDGETS = [1024, 2048, 8192, 16384, 32768];
// low/high/max 三档厂商（GLM 5.x、Kimi-K3）：极低与低同档、
// 中与高同档，界面必须说出来。
const LOW_HIGH_MAX = ['low', 'low', 'high', 'high', 'max'];

function clampNote(effort: EffortLevel, table: string[]): string {
  const i = IDX[effort];
  const v = table[i];
  if (i > 0 && table[i - 1] === v) return `（与上一档同为 ${v}，该厂商无此档）`;
  if (i < 4 && table[i + 1] === v) return `（与下一档同为 ${v}，该厂商无此档）`;
  return '';
}

function effortTableNote(effort: EffortLevel, table: string[], extra = ''): string {
  return `实际发送 reasoning_effort=${table[IDX[effort]]}${clampNote(effort, table)}${extra}`;
}

const UNSUPPORTED = '当前模型不支持推理等级调节，滑杆不会发参数（不假装生效）';

/** 当前选中模型 + 档位 → 实际参数标注（滑杆下方一行）。 */
export function effortNote(
  providerId: string | undefined,
  model: string | undefined,
  effort: EffortLevel,
): string {
  const pid = (providerId ?? '').trim().toLowerCase();
  const m = (model ?? '').trim().toLowerCase();
  const i = IDX[effort];
  if (!pid && !m) return '选模型后按该厂商的真实参数发送；普通对话与多智能体共用此等级';
  if (pid === 'team-relay' || pid === 'team-super') {
    return '经队友机中转发送，实际参数按对方模型所属厂商映射';
  }
  if (pid === 'openrouter') {
    return `实际发送 reasoning.effort=${effort}（非推理模型会忽略）`;
  }
  if (pid === 'anthropic' || pid === 'claude') {
    const adaptive = /fable|mythos|claude-opus-4-[678]|claude-sonnet-4-6|claude-(opus|sonnet|haiku)-5|claude-5/.test(m);
    return adaptive
      ? `Claude 自适应思考模型：thinking budget 可能不生效，另发 output_config.effort=${['low', 'low', 'medium', 'high', 'xhigh'][i]}，效果以厂商为准`
      : `实际发送 thinking.budget_tokens=${ANTHROPIC_BUDGETS[i]}（该厂商忽略 reasoning_effort）`;
  }
  if (pid === 'deepseek') {
    return effortTableNote(effort, ['none', 'low', 'high', 'high', 'max']);
  }
  if (['qwen', 'dashscope', 'alibaba', 'bailian'].includes(pid)) {
    if (m.includes('deepseek')) {
      return effort === 'minimal'
        ? '实际发送 enable_thinking=false（关思考）'
        : `实际发送 enable_thinking=true + reasoning_effort=${['', 'low', 'high', 'high', 'max'][i]}${effort === 'medium' ? '（与高同档）' : ''}`;
    }
    if (m.includes('kimi-k3')) return effortTableNote(effort, LOW_HIGH_MAX);
    if (/qwen|qvq|qwq|glm|kimi|minimax/.test(m)) {
      return `实际发送 enable_thinking=true + thinking_budget=${BUDGETS[i]}`;
    }
    return UNSUPPORTED;
  }
  if (pid === 'siliconflow') {
    if (m.includes('gpt-oss')) {
      return effortTableNote(effort, ['low', 'low', 'medium', 'high', 'high']);
    }
    if (/qwen|deepseek|glm|kimi|minimax|hunyuan|qwq|thinking|-r1|r1-|z1/.test(m)) {
      return `实际发送 enable_thinking=true + thinking_budget=${BUDGETS[i]}`;
    }
    return UNSUPPORTED;
  }
  if (['glm', 'zhipu', 'zai', 'z.ai'].includes(pid)) {
    if (m.includes('glm-5')) {
      if (effort === 'minimal' && !/glm-5\.[34]/.test(m)) {
        return '实际发送 thinking.type=disabled（关思考）';
      }
      return effortTableNote(effort, LOW_HIGH_MAX, ' + thinking.type=enabled');
    }
    if (/glm-4\.[567]|thinking|glm-z1|z1-/.test(m)) {
      return effort === 'minimal'
        ? '该模型只有思考开关：实际发送 thinking.type=disabled'
        : '该模型只有思考开关：实际发送 thinking.type=enabled（低~极高同档）';
    }
    return UNSUPPORTED;
  }
  if (pid === 'kimi' || pid === 'moonshot') {
    if (m.includes('kimi-k3') || m.includes('k3.1') || m === 'k3') {
      return effortTableNote(effort, LOW_HIGH_MAX);
    }
    if (/kimi-k2\.[56]/.test(m)) {
      return effort === 'minimal'
        ? '该模型只有思考开关：实际发送 thinking.type=disabled'
        : '该模型只有思考开关：实际发送 thinking.type=enabled（低~极高同档）';
    }
    return UNSUPPORTED;
  }
  if (pid === 'groq') {
    if (m.includes('gpt-oss')) return effortTableNote(effort, ['low', 'low', 'medium', 'high', 'high']);
    if (m.includes('qwen3.8')) return effortTableNote(effort, ['none', 'low', 'medium', 'high', 'high']);
    if (m.includes('muse-spark')) return effortTableNote(effort, ['low', 'low', 'medium', 'high', 'xhigh']);
    if (m.includes('qwen3')) {
      return effort === 'minimal'
        ? '实际发送 reasoning_effort=none（关推理）'
        : '该模型只有开/关：实际发送 reasoning_effort=default（低~极高同档）';
    }
    return UNSUPPORTED;
  }
  if (pid === 'xai' || pid === 'grok') {
    if (/grok-4\.[67]/.test(m)) return effortTableNote(effort, ['low', 'low', 'medium', 'high', 'xhigh']);
    if (m.includes('grok-4.5')) return effortTableNote(effort, ['low', 'low', 'medium', 'high', 'high']);
    if (m.includes('grok-4.3')) return effortTableNote(effort, ['none', 'low', 'medium', 'high', 'high']);
    if (m.includes('grok-3-mini')) return effortTableNote(effort, ['low', 'low', 'low', 'high', 'high']);
    return UNSUPPORTED;
  }
  if (pid === 'google' || pid === 'gemini') {
    if (!/gemini|gemma/.test(m)) return UNSUPPORTED;
    const xhighOk = /gemini-4-(neon|hydrogen)/.test(m);
    const floorLow = /gemini-4|gemini-3\.[78]|gemini-3\.1-pro/.test(m);
    return effortTableNote(effort, [
      floorLow ? 'low' : 'minimal', 'low', 'medium', 'high',
      xhighOk ? 'xhigh' : 'high',
    ]);
  }
  if (pid === 'ollama') {
    return `实际发送 reasoning_effort=${['none', 'low', 'medium', 'high', 'max'][i]}（开关型本地模型会在上游折叠）`;
  }
  if (pid === 'openai' || pid === 'azure') {
    if (m.includes('gpt-5-chat') || m.includes('chat-latest')) return UNSUPPORTED;
    if (m.includes('codex')) {
      const xhighOk = /5\.[1-6]|gpt-6/.test(m);
      return effortTableNote(effort, ['low', 'low', 'medium', 'high', xhighOk ? 'xhigh' : 'high']);
    }
    if (m.includes('gpt-6') || /gpt-5\.[2-6]/.test(m)) {
      return effortTableNote(effort, ['low', 'low', 'medium', 'high', 'xhigh']);
    }
    if (m.includes('gpt-5.1')) return effortTableNote(effort, ['none', 'low', 'medium', 'high', 'high']);
    if (m.includes('gpt-5')) return effortTableNote(effort, ['minimal', 'low', 'medium', 'high', 'high']);
    if (/^(o1|o3|o4)/.test(m) || /\/(o1|o3|o4)/.test(m)) {
      return effortTableNote(effort, ['low', 'low', 'medium', 'high', 'high']);
    }
    return UNSUPPORTED;
  }
  // 未收录厂商/自定义上游：后端按地址识别已知厂商，其余
  // 五档原样透传，是否生效取决于上游模型。
  return `自定义上游：透传 reasoning_effort=${effort}，是否生效取决于上游模型`;
}
