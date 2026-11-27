import type { ModelApiFormat, ModelCapability, ModelInputType, ModelSetting } from "@/types/domain";

/** 厂商层默认上下文窗口；与 Rust `DEFAULT_CONTEXT_WINDOW` 和迁移默认值一致。 */
export const DEFAULT_CONTEXT_WINDOW = 65536;
export const MIN_CONTEXT_WINDOW = 1024;

/** 输入类型选项；`text` 是基线，始终可用。 */
export const MODEL_INPUT_TYPE_OPTIONS: { value: ModelInputType; label: string }[] = [
  { value: "text", label: "文本" },
  { value: "image", label: "图片" },
  { value: "video", label: "视频" },
  { value: "pdf", label: "PDF" },
];

/** 模型能力选项。 */
export const MODEL_CAPABILITY_OPTIONS: { value: ModelCapability; label: string }[] = [
  { value: "structuredOutput", label: "结构化输出" },
  { value: "nativeSearch", label: "原生联网搜索" },
  { value: "systemMessage", label: "对话中系统消息" },
];

/** 推理档位可选预设；顺序即从低到高。仅供界面快捷勾选，模型可保存任意自定义档位名。 */
export const MODEL_REASONING_LEVEL_OPTIONS: string[] = [
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

/** 协议格式选项；界面上标注实际请求路径。 */
export const MODEL_API_FORMAT_OPTIONS: {
  value: ModelApiFormat;
  label: string;
  hint: string;
}[] = [
  {
    value: "chat",
    label: "Chat Completions（/chat/completions）",
    hint: "OpenAI 兼容聊天补全接口，兼容性最好。",
  },
  {
    value: "responses",
    label: "Responses（/responses）",
    hint: "OpenAI Responses 接口，支持 reasoning.effort 与扁平工具项。",
  },
];

/** 单个模型的默认设置：无覆盖、默认启用、只支持文本。 */
export function createDefaultModelSetting(): ModelSetting {
  return {
    supportsReasoning: true,
    reasoningDialect: "none",
    reasoningEffort: null,
    enabled: true,
    contextWindow: null,
    maxOutputTokens: null,
    inputTypes: ["text"],
    capabilities: [],
    reasoningLevels: [],
    reasoningMapping: null,
    temperature: null,
    maxTokens: null,
    reasoningParamName: null,
  };
}

/** 把可能缺失字段的旧数据补全成完整 `ModelSetting`。 */
export function normalizeModelSetting(setting: Partial<ModelSetting> | undefined): ModelSetting {
  const defaults = createDefaultModelSetting();
  if (!setting) {
    return defaults;
  }
  return {
    supportsReasoning: setting.supportsReasoning !== false,
    reasoningDialect: setting.reasoningDialect ?? defaults.reasoningDialect,
    reasoningEffort: setting.supportsReasoning === false ? null : (setting.reasoningEffort ?? null),
    enabled: setting.enabled !== false,
    contextWindow: setting.contextWindow ?? null,
    maxOutputTokens: setting.maxOutputTokens ?? null,
    inputTypes: setting.inputTypes ?? defaults.inputTypes,
    capabilities: setting.capabilities ?? [],
    reasoningLevels: setting.reasoningLevels ?? [],
    reasoningMapping: setting.reasoningMapping ?? null,
    temperature: setting.temperature ?? null,
    maxTokens: setting.maxTokens ?? null,
    reasoningParamName: setting.reasoningParamName ?? null,
  };
}

/** 读取某模型的设置；缺失时返回默认值。 */
export function findModelSetting(
  settings: Record<string, ModelSetting> | undefined,
  model: string,
): ModelSetting {
  return normalizeModelSetting(settings?.[model]);
}

/** 把上下文窗口格式化成 1.1M / 500K 这样的紧凑标签。 */
export function formatContextWindowLabel(context_window: number | null): string {
  if (context_window === null || !Number.isFinite(context_window) || context_window <= 0) {
    return "";
  }
  if (context_window >= 1_000_000) {
    const millions = context_window / 1_000_000;
    return `${Number.isInteger(millions) ? millions : millions.toFixed(1)}M`;
  }
  if (context_window >= 1_000) {
    const thousands = context_window / 1_000;
    return `${Number.isInteger(thousands) ? thousands : thousands.toFixed(0)}K`;
  }
  return String(context_window);
}
