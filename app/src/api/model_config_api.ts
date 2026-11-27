import { invokeCommand } from "@/api/transport";
import type {
  ModelConfigInput,
  ModelConfigView,
  ModelInputType,
  TestModelResult,
} from "@/types/domain";

export function listModelConfigs(): Promise<ModelConfigView[]> {
  return invokeCommand<ModelConfigView[]>("list_model_configs");
}

export function saveModelConfig(input: ModelConfigInput): Promise<ModelConfigView> {
  return invokeCommand<ModelConfigView>("save_model_config", { input });
}

export function deleteModelConfig(config_id: string): Promise<void> {
  return invokeCommand<void>("delete_model_config", { configId: config_id });
}

export function setDefaultModelConfig(config_id: string): Promise<ModelConfigView[]> {
  return invokeCommand<ModelConfigView[]>("set_default_model_config", {
    configId: config_id,
  });
}

/**
 * 发一次最小请求验证连通性。
 *
 * 注意：当前后端 `test_model_config`（`app/src-tauri/src/commands/model_config.rs`）
 * 只接收 `config_id`，始终用 `config.model` 测试；这里多传的 `modelId` 会被 Tauri 忽略，
 * 因此接上后端参数之前，传 `model_id` 与不传的实际效果相同。
 */
export function testModelConfig(
  config_id: string,
  model_id?: string | null,
): Promise<TestModelResult> {
  return invokeCommand<TestModelResult>("test_model_config", {
    configId: config_id,
    modelId: model_id ?? null,
  });
}

/** 由后端解析当前实际生效的配置，前端不再自行回退。 */
export function getEffectiveModelConfig(): Promise<ModelConfigView | null> {
  return invokeCommand<ModelConfigView | null>("get_effective_model_config");
}

export interface ListAvailableModelsParams {
  baseUrl: string;
  apiKey?: string | null;
  configId?: string | null;
}

/** 按 OpenAI 兼容的 `/models` 拉取候选模型名。后端只返回名字，没有元信息字段。 */
export function listAvailableModels(params: ListAvailableModelsParams): Promise<string[]> {
  return invokeCommand<string[]>("list_available_models", {
    baseUrl: params.baseUrl,
    apiKey: params.apiKey ?? null,
    configId: params.configId ?? null,
  });
}

/**
 * `inferModelDefaults` 的返回结构；字段与 `ModelSetting` 同名，便于直接用于表单预填。
 * 所有值都可能为 `null` / 默认值——推断不出就是推断不出，不做兜底编造。
 */
export interface InferredModelDefaults {
  contextWindow: number | null;
  maxOutputTokens: number | null;
  inputTypes: ModelInputType[];
  /** 命中的模式说明，供界面标注「本地猜测」的来源；空数组表示没有任何依据。 */
  hints: string[];
}

/** 模型名里显式写了容量时的匹配：`32k` / `128k` / `1m`。 */
const NAME_CAPACITY_PATTERN = /(\d+(?:\.\d+)?)([km])(?![a-z])/i;

/** 按家族名锚定的上下文窗口猜测；命中即用，值取各厂商公开的常见规格。 */
const MODEL_NAME_CONTEXT_ANCHORS: { pattern: RegExp; context_window: number; label: string }[] = [
  { pattern: /gpt-4\.1/i, context_window: 1_047_576, label: "gpt-4.1" },
  { pattern: /gpt-4o/i, context_window: 128_000, label: "gpt-4o" },
  { pattern: /gpt-3\.5/i, context_window: 16_385, label: "gpt-3.5" },
  { pattern: /claude/i, context_window: 200_000, label: "claude" },
  { pattern: /gemini/i, context_window: 1_048_576, label: "gemini" },
];

/** 名称里出现这些片段时，猜该模型支持图片输入。 */
const MODEL_NAME_IMAGE_PATTERNS: RegExp[] = [
  /(?:^|[/_-])gpt-4o(?:$|[/_-])/i,
  /(?:^|[/_-])gpt-4\.1(?:$|[/_-])/i,
  /omni/i,
  /vision/i,
  /(?:^|[/_-])vl(?:$|[/_-])/i,
  /claude/i,
  /gemini/i,
];

/**
 * 按模型名猜测上下文窗口与输入类型，只用于配置表单的预填。
 *
 * 这是**纯前端本地猜测**，不是后端元信息：后端 `list_available_models` 只返回
 * `string[]`（`app/src-tauri/src/commands/model_config.rs` 中的 `parse_model_ids`），
 * 也不存在查询模型元信息的命令，所以这里只能按命名约定做启发式推断。
 * 推断结果一律不可信：调用方应允许用户覆盖，也不要据此做预算切分等硬性判断。
 */
export function inferModelDefaults(model_id: string): InferredModelDefaults {
  const name = model_id.trim().toLowerCase();
  const hints: string[] = [];
  let context_window: number | null = null;

  const capacity_match = NAME_CAPACITY_PATTERN.exec(name);
  if (capacity_match) {
    const amount = Number(capacity_match[1]);
    const unit = capacity_match[2].toLowerCase();
    if (Number.isFinite(amount) && amount > 0) {
      context_window = Math.round(amount * (unit === "m" ? 1024 * 1024 : 1024));
      hints.push(`名称含 ${capacity_match[0]}，按 ${unit.toUpperCase()} 换算`);
    }
  }

  if (context_window === null) {
    for (const anchor of MODEL_NAME_CONTEXT_ANCHORS) {
      if (anchor.pattern.test(name)) {
        context_window = anchor.context_window;
        hints.push(`名称匹配 ${anchor.label}`);
        break;
      }
    }
  }

  const supports_image = MODEL_NAME_IMAGE_PATTERNS.some((pattern) => pattern.test(name));
  if (supports_image) {
    hints.push("名称疑似支持图片输入");
  }
  const input_types: ModelInputType[] = supports_image ? ["text", "image"] : ["text"];

  return {
    contextWindow: context_window,
    // 输出上限与上下文窗口没有稳定换算关系，这里不猜，保持 null 由用户填写。
    maxOutputTokens: null,
    inputTypes: input_types,
    hints,
  };
}

/** 服务端声明的模型元信息；字段为 null 表示该网关没提供。 */
export interface ModelInfo {
  id: string;
  contextWindow: number | null;
  maxOutputTokens: number | null;
  inputModalities: string[];
}

export interface ListModelInfosParams {
  baseUrl: string;
  apiKey?: string | null;
  configId?: string | null;
}

/**
 * 拉取模型列表**并带上服务端声明的元信息**，用于自动带出上下文窗口等字段。
 *
 * 与 `listAvailableModels` 共用鉴权口径；元信息缺失时前端自行降级为本地推断。
 */
export async function listModelInfos(params: ListModelInfosParams): Promise<ModelInfo[]> {
  return invokeCommand<ModelInfo[]>("list_model_infos", {
    baseUrl: params.baseUrl,
    apiKey: params.apiKey ?? null,
    configId: params.configId ?? null,
  });
}

/**
 * 读取某个配置的明文 API Key，供设置页「显示 Key」使用。
 *
 * 只在用户显式点击眼睛按钮时调用；返回值不写日志、不进 toast。
 * 未配置 Key 时返回 null。
 */
export async function revealModelApiKey(config_id: string): Promise<string | null> {
  return invokeCommand<string | null>("reveal_model_api_key", { configId: config_id });
}
