import { generateId } from "@/shared/lib/id";
import { validateModelExtraParams } from "@/shared/lib/model_extra_params";
import type {
  ModelConfigInput,
  ModelConfigView,
  ModelReasoningDialect,
  ModelReasoningEffort,
  ModelSetting,
  TestModelResult,
} from "@/types/domain";
import {
  createMockError,
  loadMockDatabase,
  readString,
  saveMockDatabaseNow,
} from "./mock_state";
import type { MockArgs, MockHandler } from "./mock_state";

const DEFAULT_CONTEXT_WINDOW = 65536;
const MIN_CONTEXT_WINDOW = 1024;
const REASONING_DIALECTS: ModelReasoningDialect[] = [
  "none",
  "openai",
  "deepseek",
  "anthropic",
  "gemini",
];
const REASONING_EFFORTS: ModelReasoningEffort[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "max",
];

function normalizeReasoningDialect(
  value: ModelReasoningDialect | null | undefined,
  fallback: ModelReasoningDialect,
): ModelReasoningDialect {
  const dialect = value ?? fallback;
  if (!REASONING_DIALECTS.includes(dialect)) {
    throw createMockError("invalidInput", `推理参数格式 ${dialect} 不受支持`);
  }
  return dialect;
}

function normalizeReasoningEffort(
  value: ModelReasoningEffort | null | undefined,
  fallback: ModelReasoningEffort,
): ModelReasoningEffort {
  const effort = value ?? fallback;
  if (!REASONING_EFFORTS.includes(effort)) {
    throw createMockError("invalidInput", `思考强度 ${effort} 不受支持`);
  }
  return effort;
}

function normalizeModels(values: string[] | null | undefined, fallback: string): string[] {
  const models: string[] = [];
  for (const value of values ?? [fallback]) {
    const trimmed = value.trim();
    if (trimmed && !models.includes(trimmed)) {
      models.push(trimmed);
    }
  }
  if (models.length === 0) {
    throw createMockError("invalidInput", "至少选择一个模型");
  }
  return models;
}

/** 与后端一致：剪掉已移除模型，校验强度，不支持思考的模型清空强度。 */
function normalizeModelSettings(
  input: Record<string, ModelSetting> | null | undefined,
  existing: Record<string, ModelSetting> | undefined,
  models: string[],
): Record<string, ModelSetting> {
  const source = input ?? existing ?? {};
  const normalized: Record<string, ModelSetting> = {};
  for (const model of models) {
    const setting = source[model];
    if (!setting) {
      continue;
    }
    const supports_reasoning = setting.supportsReasoning !== false;
    let reasoning_effort: ModelReasoningEffort | null = null;
    if (supports_reasoning && setting.reasoningEffort != null) {
      reasoning_effort = normalizeReasoningEffort(setting.reasoningEffort, "off");
    }
    normalized[model] = {
      supportsReasoning: supports_reasoning,
      reasoningEffort: reasoning_effort,
    };
  }
  return normalized;
}

function listModelConfigs(): ModelConfigView[] {
  return loadMockDatabase().model_configs.map((config) => ({ ...config }));
}

function parseInput(args: MockArgs): ModelConfigInput {
  const value = args.input;
  if (!value || typeof value !== "object") {
    throw createMockError("invalidInput", "缺少模型配置参数");
  }
  return value as ModelConfigInput;
}

// 与桌面端 `validate_base_url` 同规则：仅 http/https，且 `scheme://` 后必须有非空主机名。
function validateBaseUrl(base_url: string): void {
  const separator = base_url.indexOf(":");
  if (separator < 0) {
    throw createMockError("invalidInput", "base_url 不是合法的 URL");
  }
  if (separator === 0) {
    throw createMockError(
      "invalidInput",
      "base_url 缺少协议，需以 http:// 或 https:// 开头",
    );
  }
  const scheme = base_url.slice(0, separator).toLowerCase();
  if (scheme !== "http" && scheme !== "https") {
    throw createMockError(
      "invalidInput",
      `base_url 仅支持 http 或 https，当前为 ${scheme}`,
    );
  }
  // WHATWG 会把 `http:/path`、`http:///path` 的首个路径段当主机名，
  // 必须按原始字符串要求 `//` 加非空主机名。
  const rest = base_url.slice(separator + 1);
  if (!rest.startsWith("//")) {
    throw createMockError("invalidInput", "base_url 缺少主机名");
  }
  const authority = rest.slice(2);
  const host_end = authority.search(/[/?#]/);
  const host = host_end >= 0 ? authority.slice(0, host_end) : authority;
  if (!host) {
    throw createMockError("invalidInput", "base_url 缺少主机名");
  }
  let parsed: URL;
  try {
    parsed = new URL(base_url);
  } catch {
    throw createMockError("invalidInput", "base_url 不是合法的 URL");
  }
  if (!parsed.hostname) {
    throw createMockError("invalidInput", "base_url 缺少主机名");
  }
}

function saveModelConfig(input: ModelConfigInput): ModelConfigView {
  const name = (input.name ?? "").trim();
  const base_url = (input.baseUrl ?? "").trim();
  const model = (input.model ?? "").trim();
  if (!name || !base_url) {
    throw createMockError("invalidInput", "名称和 base_url 不能为空");
  }
  const models = normalizeModels(input.models, model);
  validateBaseUrl(base_url);
  const temperature = input.temperature ?? 0.7;
  if (temperature < 0 || temperature > 2) {
    throw createMockError("invalidInput", "temperature 需在 0 到 2 之间");
  }
  if (input.maxTokens != null && input.maxTokens <= 0) {
    throw createMockError("invalidInput", "max_tokens 必须为正整数");
  }
  if (
    input.contextWindow != null &&
    (!Number.isInteger(input.contextWindow) || input.contextWindow < MIN_CONTEXT_WINDOW)
  ) {
    throw createMockError(
      "invalidInput",
      `上下文窗口需为不小于 ${MIN_CONTEXT_WINDOW} 的整数`,
    );
  }

  const database = loadMockDatabase();
  const requested_id = input.id?.trim() || null;
  const existing = requested_id
    ? database.model_configs.find((config) => config.id === requested_id)
    : undefined;
  if (requested_id && !existing) {
    throw createMockError("notFound", `模型配置 ${requested_id} 不存在`);
  }

  const config_id = existing?.id ?? generateId();
  const api_key = (input.apiKey ?? "").trim();
  const has_api_key = api_key.length > 0 ? true : (existing?.hasApiKey ?? false);
  const now = Date.now();

  let is_default = existing?.isDefault ?? false;
  if (input.isDefault === true) {
    is_default = true;
  } else if (input.isDefault === false) {
    is_default = false;
  } else if (!existing && database.model_configs.length === 0) {
    is_default = true;
  }
  // 至少要有一套默认配置：没有其他默认项时，当前配置自动成为默认。
  const has_other_default = database.model_configs.some(
    (config) => config.isDefault && config.id !== config_id,
  );
  if (!has_other_default) {
    is_default = true;
  }

  const reasoning_dialect = normalizeReasoningDialect(
    input.reasoningDialect,
    existing?.reasoningDialect ?? "none",
  );
  const reasoning_effort = normalizeReasoningEffort(
    input.reasoningEffort,
    existing?.reasoningEffort ?? "off",
  );
  const extra_param_validation = validateModelExtraParams(
    input.extraParams ?? existing?.extraParams ?? [],
  );
  if (extra_param_validation.errors.length > 0) {
    throw createMockError("invalidInput", extra_param_validation.errors[0]);
  }

  const view: ModelConfigView = {
    id: config_id,
    name,
    baseUrl: base_url,
    model: models[0],
    models,
    temperature,
    maxTokens: input.maxTokens ?? existing?.maxTokens ?? null,
    contextWindow:
      input.contextWindow ?? existing?.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
    reasoningDialect: reasoning_dialect,
    reasoningEffort: reasoning_effort,
    modelSettings: normalizeModelSettings(
      input.modelSettings,
      existing?.modelSettings,
      models,
    ),
    extraParams: extra_param_validation.normalized,
    isDefault: is_default,
    hasApiKey: has_api_key,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };

  if (is_default) {
    database.model_configs = database.model_configs.map((config) =>
      config.id === config_id ? config : { ...config, isDefault: false },
    );
  }
  const index = database.model_configs.findIndex((config) => config.id === config_id);
  if (index >= 0) {
    database.model_configs[index] = view;
  } else {
    database.model_configs.push(view);
  }
  saveMockDatabaseNow();
  return { ...view };
}

function deleteModelConfig(config_id: string): void {
  const database = loadMockDatabase();
  const exists = database.model_configs.some((config) => config.id === config_id);
  if (!exists) {
    throw createMockError("notFound", `模型配置 ${config_id} 不存在`);
  }
  database.model_configs = database.model_configs.filter(
    (config) => config.id !== config_id,
  );
  // 与后端一致：默认项被删后，把最近更新的一条重新设为默认。
  if (database.model_configs.length > 0 && !database.model_configs.some((config) => config.isDefault)) {
    const fallback = [...database.model_configs].sort((left, right) => right.updatedAt - left.updatedAt)[0];
    database.model_configs = database.model_configs.map((config) =>
      config.id === fallback.id ? { ...config, isDefault: true } : config,
    );
  }
  saveMockDatabaseNow();
}

function setDefaultModelConfig(config_id: string): ModelConfigView[] {
  const database = loadMockDatabase();
  const exists = database.model_configs.some((config) => config.id === config_id);
  if (!exists) {
    throw createMockError("notFound", `模型配置 ${config_id} 不存在`);
  }
  database.model_configs = database.model_configs.map((config) => ({
    ...config,
    isDefault: config.id === config_id,
    updatedAt: config.id === config_id ? Date.now() : config.updatedAt,
  }));
  saveMockDatabaseNow();
  return listModelConfigs();
}

async function testModelConfig(config_id: string): Promise<TestModelResult> {
  const config = loadMockDatabase().model_configs.find((item) => item.id === config_id);
  if (!config) {
    throw createMockError("notFound", `模型配置 ${config_id} 不存在`);
  }
  if (!config.hasApiKey) {
    return { ok: false, message: "尚未保存 API Key", latencyMs: 0 };
  }
  const started_at = Date.now();
  await new Promise((resolve) => {
    window.setTimeout(resolve, 120);
  });
  return {
    ok: true,
    message: "连接成功（浏览器预览模拟）",
    latencyMs: Date.now() - started_at,
  };
}

// 浏览器预览不做真实跨域请求，按 Base URL 返回稳定的演示候选。
async function listAvailableModels(args: MockArgs): Promise<string[]> {
  const base_url = readString(args, "baseUrl").trim();
  validateBaseUrl(base_url);
  await new Promise((resolve) => {
    window.setTimeout(resolve, 200);
  });
  let demo: string[];
  if (base_url.includes("deepseek.com")) {
    demo = ["deepseek-chat", "deepseek-reasoner"];
  } else if (base_url.includes("dashscope.aliyuncs.com")) {
    demo = ["qwen-plus", "qwen-max", "qwen-turbo"];
  } else if (base_url.includes("moonshot.cn")) {
    demo = ["moonshot-v1-8k", "moonshot-v1-32k", "moonshot-v1-128k"];
  } else if (base_url.includes("bigmodel.cn")) {
    demo = ["glm-4-plus", "glm-4-air", "glm-4-flash"];
  } else if (base_url.includes("opencode.ai")) {
    // 与 OpenCode Go 的 /zen/go/v1/models 实际返回保持同源，避免预览与桌面端数量不一致。
    demo = [
      "deepseek-v4.1-flash",
      "deepseek-v4-pro",
      "glm-5.3",
      "grok-4.7",
      "muse-spark-1.2-contributor",
      "muse-spark-1.3-contributor",
      "glm-5.3-flash",
      "gpt-5.6-luna",
      "gpt-6-luna",
      "claude-haiku-5-5",
      "hy3",
      "hy4-preview",
      "kimi-k2.7-code",
      "kimi-k3",
      "mimo-v2.6-flash",
      "mimo-v2.6-pro",
      "minimax-m3",
      "minimax-m3.1-flash",
      "step-5-preview",
      "beam-free",
      "qwen3.8-max",
      "qwen3.8-flash",
      "qwen3.7-plus",
      "kimi-k3.1-pro",
      "iceman-contributor-free",
      "gemini-4-argon",
      "hy4",
      "hy4-flash-free",
      "qwen4-max",
      "longcat-2.5",
    ];
  } else if (base_url.includes("siliconflow.cn")) {
    demo = ["deepseek-ai/DeepSeek-V3", "Qwen/Qwen2.5-72B-Instruct"];
  } else {
    demo = ["gpt-4o-mini", "gpt-4o", "gpt-4.1-mini"];
  }
  const existing = loadMockDatabase()
    .model_configs.flatMap((config) => (config.models ?? [config.model]))
    .filter(Boolean);
  return Array.from(new Set([...demo, ...existing])).sort();
}

export const model_config_command_handlers: Record<string, MockHandler> = {
  list_model_configs: () => listModelConfigs(),
  list_available_models: (args) => listAvailableModels(args),
  save_model_config: (args) => saveModelConfig(parseInput(args)),
  delete_model_config: (args) => {
    deleteModelConfig(readString(args, "configId"));
    return undefined;
  },
  set_default_model_config: (args) => setDefaultModelConfig(readString(args, "configId")),
  // 与桌面端一致：只有默认项生效，没有默认项即视为未配置。
  get_effective_model_config: () =>
    listModelConfigs().find((config) => config.isDefault) ?? null,
  test_model_config: (args) => testModelConfig(readString(args, "configId")),
};
