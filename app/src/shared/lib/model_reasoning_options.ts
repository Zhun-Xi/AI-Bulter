import type { ModelReasoningDialect, ModelReasoningEffort } from "@/types/domain";

/** 推理参数方言选项；设置页与对话页选择器共用同一套文案。 */
export const REASONING_DIALECT_OPTIONS: {
  value: ModelReasoningDialect;
  label: string;
  hint: string;
}[] = [
  { value: "none", label: "不发送", hint: "不追加任何思考字段，兼容大多数网关。" },
  {
    value: "openai",
    label: "OpenAI",
    hint: "发送 reasoning_effort（minimal/low/medium/high；“最高”按 high 发送）。",
  },
  {
    value: "deepseek",
    label: "DeepSeek",
    hint: "发送 thinking.type = enabled；强度不影响该字段的取值。",
  },
  {
    value: "anthropic",
    label: "Anthropic",
    hint: "发送 thinking.type = enabled 与 thinking.budget_tokens，预算按强度换算并受 max_tokens 限制。",
  },
  {
    value: "gemini",
    label: "Gemini",
    hint: "发送 thinkingConfig.thinkingBudget，预算按强度换算（1024–32768）。",
  },
];

export const REASONING_EFFORT_OPTIONS: { value: ModelReasoningEffort; label: string }[] = [
  { value: "off", label: "关闭（不发送）" },
  { value: "minimal", label: "最低" },
  { value: "low", label: "低" },
  { value: "medium", label: "中" },
  { value: "high", label: "高" },
  { value: "max", label: "最高" },
];

/** 对话页胶囊与触发条用的短文案。 */
export const EFFORT_SHORT_LABELS: Record<ModelReasoningEffort, string> = {
  off: "关闭",
  minimal: "最低",
  low: "低",
  medium: "中",
  high: "高",
  max: "最高",
};

export function findDialectLabel(dialect: ModelReasoningDialect): string {
  return REASONING_DIALECT_OPTIONS.find((option) => option.value === dialect)?.label ?? dialect;
}

export function findEffortLabel(effort: ModelReasoningEffort): string {
  return REASONING_EFFORT_OPTIONS.find((option) => option.value === effort)?.label ?? effort;
}
