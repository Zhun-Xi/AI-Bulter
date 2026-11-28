import type { ModelReasoningDialect } from "@/types/domain";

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
    hint: "把选中的档位原样写入 reasoning_effort 字段（如 low / xhigh）。",
  },
  {
    value: "deepseek",
    label: "DeepSeek",
    hint: "发送 thinking.type = enabled；档位不影响该字段的取值。",
  },
  {
    value: "anthropic",
    label: "Anthropic",
    hint: "发送 thinking.type = enabled 与 thinking.budget_tokens，预算按档位换算并受 max_tokens 限制。",
  },
  {
    value: "gemini",
    label: "Gemini",
    hint: "发送 thinkingConfig.thinkingBudget，预算按档位换算（1024–32768）。",
  },
];

export function findDialectLabel(dialect: ModelReasoningDialect): string {
  return REASONING_DIALECT_OPTIONS.find((option) => option.value === dialect)?.label ?? dialect;
}
