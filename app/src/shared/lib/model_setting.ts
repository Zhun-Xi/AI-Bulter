import type {
  ModelApiFormat,
  ModelCapability,
  ModelInputType,
  ModelReasoningDialect,
  ModelSetting,
} from "@/types/domain";

/** 厂商层默认上下文窗口；与 Rust `DEFAULT_CONTEXT_WINDOW` 和迁移默认值一致。 */
export const DEFAULT_CONTEXT_WINDOW = 65536;
export const MIN_CONTEXT_WINDOW = 1024;

/** 输入类型选项；`text` 是基线，始终可用。 */
export const MODEL_INPUT_TYPE_OPTIONS: { value: ModelInputType; label: string }[] = [
  { value: "text", label: "文本" },
  { value: "image", label: "图片" },
  { value: "video", label: "视频" },
  { value: "audio", label: "语音" },
  { value: "pdf", label: "PDF" },
];

/** 模型能力选项。 */
export const MODEL_CAPABILITY_OPTIONS: { value: ModelCapability; label: string }[] = [
  { value: "structuredOutput", label: "结构化输出" },
  { value: "nativeSearch", label: "原生联网搜索" },
  { value: "systemMessage", label: "对话中系统消息" },
];

/** 推理方言白名单；与后端 `ALL_DIALECT_IDS` 一致。 */
export const MODEL_REASONING_DIALECTS: ModelReasoningDialect[] = [
  "none",
  "openai",
  "deepseek",
  "anthropic",
  "gemini",
];

/**
 * 把外部字符串收敛成合法方言；未知值回落到 `fallback`。
 *
 * 探测结果（网关/云端）里的方言是自由字符串，不能直接写进设置。
 */
export function normalizeReasoningDialect(
  value: string | null | undefined,
  fallback: ModelReasoningDialect = "none",
): ModelReasoningDialect {
  const dialect = (value ?? "").trim().toLowerCase();
  return MODEL_REASONING_DIALECTS.includes(dialect as ModelReasoningDialect)
    ? (dialect as ModelReasoningDialect)
    : fallback;
}

/** 推理档位可选预设；顺序即从低到高。仅供界面快捷勾选，模型可保存任意自定义档位名。 */
export const MODEL_REASONING_LEVEL_OPTIONS: string[] = [
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

/** 内置档位的界面短标签；勾选里的自定义档位不在表内，由 `findReasoningLevelLabel` 原样显示。 */
const MODEL_REASONING_LEVEL_SHORT_LABELS: Record<string, string> = {
  none: "不发送",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "超高",
  max: "最高",
};

/** 档位的界面标签：内置档位用中文短标签，自定义档位原样显示。 */
export function findReasoningLevelLabel(level: string): string {
  return MODEL_REASONING_LEVEL_SHORT_LABELS[level] ?? level;
}

/**
 * 勾选档位中的最高档；会话里没选档位时按它发送。
 *
 * 内置档位按 `MODEL_REASONING_LEVEL_OPTIONS` 的从低到高顺序取最后者；
 * 自定义档位语义未知，视作最高档（多个自定义时取勾选数组里最后一个）。
 * `none` 不参与——它表示「不发送」，不是一档强度。
 */
export function findHighestLevel(levels: string[]): string | null {
  const real = levels.filter((level) => level.trim() !== "" && level !== "none");
  if (real.length === 0) {
    return null;
  }
  const custom = real.filter((level) => !MODEL_REASONING_LEVEL_OPTIONS.includes(level));
  if (custom.length > 0) {
    return custom[custom.length - 1];
  }
  return real.reduce((highest, level) =>
    MODEL_REASONING_LEVEL_OPTIONS.indexOf(level) >
    MODEL_REASONING_LEVEL_OPTIONS.indexOf(highest)
      ? level
      : highest,
  );
}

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

/**
 * 单个模型的默认设置：无覆盖、默认启用、只支持文本。
 *
 * 这里就是 5 层决策的**第 5 层安全值**——没有任何来源能确认时的兜底：
 * 不发送思考参数、只支持文本输入、上下文窗口留空（继承厂商层 65536）。
 * 思考默认关闭而不是打开：给不支持思考的模型塞字段会直接 400。
 */
export function createDefaultModelSetting(): ModelSetting {
  return {
    supportsReasoning: false,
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
