import { generateId } from "@/shared/lib/id";
import { validateModelExtraParams } from "@/shared/lib/model_extra_params";
import type {
  ModelConfigHeader,
  ModelConfigInput,
  ModelConfigView,
  ModelReasoningDialect,
  ModelReasoningEffort,
  ModelSetting,
  TestModelResult,
} from "@/types/domain";
import {
  MODEL_CAPABILITY_OPTIONS,
  MODEL_INPUT_TYPE_OPTIONS,
} from "@/shared/lib/model_setting";
import {
  createMockError,
  loadMockDatabase,
  readOptionalString,
  readString,
  saveMockDatabaseNow,
} from "./mock_state";
import type { MockArgs, MockHandler } from "./mock_state";

const DEFAULT_CONTEXT_WINDOW = 65536;
const MIN_CONTEXT_WINDOW = 1024;
const MODEL_INPUT_TYPES = MODEL_INPUT_TYPE_OPTIONS.map((option) => option.value);
const MODEL_CAPABILITIES = MODEL_CAPABILITY_OPTIONS.map((option) => option.value);
const API_FORMATS = ["chat", "responses"] as const;
const REASONING_DIALECTS: ModelReasoningDialect[] = [
  "none",
  "openai",
  "deepseek",
  "anthropic",
  "gemini",
];
/** 旧 UI 的内置档位；模型没勾任何档位时仍放行（与后端 `BUILTIN_REASONING_LEVELS` 一致）。 */
const BUILTIN_REASONING_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"];

/** 与后端 `normalize_choice` 一致：去空白、转小写，空值回落到 fallback。 */
function normalizeReasoningDialect(
  value: string | null | undefined,
  fallback: ModelReasoningDialect,
): ModelReasoningDialect {
  const dialect = (value ?? "").trim().toLowerCase() || fallback;
  if (!REASONING_DIALECTS.includes(dialect as ModelReasoningDialect)) {
    throw createMockError("invalidInput", `推理参数格式 ${dialect} 不受支持`);
  }
  return dialect as ModelReasoningDialect;
}

/** 与后端 `normalize_reasoning_effort_value` 一致：默认档位须在勾选档位内；未勾档位时放行内置集合。 */
function findNormalizedReasoningEffort(
  value: string | null | undefined,
  levels: string[],
): ModelReasoningEffort | null {
  const effort = (value ?? "").trim().toLowerCase();
  if (!effort) {
    return null;
  }
  const is_allowed =
    effort === "off" ||
    effort === "none" ||
    levels.some((level) => level.toLowerCase() === effort) ||
    (levels.length === 0 && BUILTIN_REASONING_LEVELS.includes(effort));
  if (!is_allowed) {
    throw createMockError("invalidInput", `思考强度 ${effort} 未在该模型的档位中勾选`);
  }
  return effort as ModelReasoningEffort;
}

/// 与桌面端 `normalize_models` 同口径：去空保序去重，允许为空（新建厂商可先不挂模型）。
function normalizeModels(values: string[] | null | undefined, fallback: string): string[] {
  const source = values ?? (fallback.trim() ? [fallback] : []);
  const models: string[] = [];
  for (const value of source) {
    const trimmed = value.trim();
    if (trimmed && !models.includes(trimmed)) {
      models.push(trimmed);
    }
  }
  return models;
}

/** 与后端 `normalize_free_string_list` 一致：去空、去重，不限制取值。 */
function normalizeFreeStringList(values: string[] | null | undefined): string[] {
  const normalized: string[] = [];
  for (const value of values ?? []) {
    const trimmed = value.trim();
    if (trimmed && !normalized.includes(trimmed)) {
      normalized.push(trimmed);
    }
  }
  return normalized;
}

/** 与后端一致：剪掉已移除模型，校验方言与强度，不支持思考的模型清空强度。 */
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
    const reasoning_dialect = normalizeReasoningDialect(setting.reasoningDialect, "none");
    const reasoning_levels = normalizeFreeStringList(setting.reasoningLevels);
    const reasoning_effort: ModelReasoningEffort | null = supports_reasoning
      ? findNormalizedReasoningEffort(setting.reasoningEffort, reasoning_levels)
      : null;
    normalized[model] = {
      supportsReasoning: supports_reasoning,
      reasoningDialect: reasoning_dialect,
      reasoningEffort: reasoning_effort,
      enabled: setting.enabled !== false,
      contextWindow:
        typeof setting.contextWindow === "number" && setting.contextWindow > 0
          ? setting.contextWindow
          : null,
      maxOutputTokens:
        typeof setting.maxOutputTokens === "number" && setting.maxOutputTokens > 0
          ? setting.maxOutputTokens
          : null,
      inputTypes: Array.isArray(setting.inputTypes)
        ? (setting.inputTypes.filter((item) =>
            MODEL_INPUT_TYPES.includes(item as never),
          ) as never)
        : ["text"],
      capabilities: Array.isArray(setting.capabilities)
        ? (setting.capabilities.filter((item) =>
            MODEL_CAPABILITIES.includes(item as never),
          ) as never)
        : [],
      reasoningLevels: reasoning_levels,
      reasoningMapping:
        setting.reasoningMapping && typeof setting.reasoningMapping === "object"
          ? setting.reasoningMapping
          : null,
      temperature:
        typeof setting.temperature === "number" && Number.isFinite(setting.temperature)
          ? setting.temperature
          : null,
      maxTokens:
        typeof setting.maxTokens === "number" && setting.maxTokens > 0
          ? setting.maxTokens
          : null,
      reasoningParamName:
        typeof setting.reasoningParamName === "string" && setting.reasoningParamName.trim()
          ? setting.reasoningParamName.trim()
          : null,
    };
  }
  return normalized;
}

function normalizeCustomHeaders(
  headers: ModelConfigHeader[] | null | undefined,
): ModelConfigHeader[] {
  const result: ModelConfigHeader[] = [];
  for (const entry of headers ?? []) {
    const key = (entry.key ?? "").trim();
    const value = (entry.value ?? "").trim();
    if (!key && !value) {
      continue;
    }
    if (entry.enabled && !key) {
      throw createMockError("invalidInput", "已启用的请求头键名不能为空");
    }
    result.push({ enabled: entry.enabled !== false, key, value });
  }
  return result;
}

function listModelConfigs(): ModelConfigView[] {
  return loadMockDatabase().model_configs.map((config) => ({
    ...config,
    presetId: config.presetId ?? null,
    customHeaders: config.customHeaders ?? [],
  }));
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
  if (!name) {
    throw createMockError("invalidInput", "名称不能为空");
  }
  const models = normalizeModels(input.models, model);
  // 自定义厂商允许 Base URL 留空（占位态，发送前校验兜底）；填了就校验格式。
  if (base_url !== "") {
    validateBaseUrl(base_url);
  }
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
  // 浏览器预览没有系统钥匙串，明文存在单独的 localStorage 键里，
  // 仅为让「显示 Key」在预览中可演示；桌面端走真实钥匙串。
  if (api_key.length > 0) {
    saveMockApiKey(config_id, api_key);
  }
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

  const api_format =
    input.apiFormat && API_FORMATS.includes(input.apiFormat)
      ? input.apiFormat
      : (existing?.apiFormat ?? "chat");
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
    model: models[0] ?? "",
    models,
    temperature,
    maxTokens: input.maxTokens ?? existing?.maxTokens ?? null,
    contextWindow:
      input.contextWindow ?? existing?.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
    apiFormat: api_format,
    modelSettings: normalizeModelSettings(
      input.modelSettings,
      existing?.modelSettings,
      models,
    ),
    presetId:
      input.presetId !== undefined
        ? (input.presetId?.trim() || null)
        : (existing?.presetId ?? null),
    customHeaders:
      input.customHeaders !== undefined
        ? normalizeCustomHeaders(input.customHeaders)
        : (existing?.customHeaders ?? []),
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

/** 指定 `model_id` 时只测该模型；为空时回退到配置主模型（`models[0]`）。 */
async function testModelConfig(
  config_id: string,
  model_id?: string | null,
): Promise<TestModelResult> {
  const config = loadMockDatabase().model_configs.find((item) => item.id === config_id);
  if (!config) {
    throw createMockError("notFound", `模型配置 ${config_id} 不存在`);
  }
  const selected_model = model_id?.trim() || null;
  // 与后端一致：先校验指定模型是否属于该配置，再去检查 API Key。
  if (selected_model && !config.models.includes(selected_model)) {
    throw createMockError(
      "invalidInput",
      `模型 ${selected_model} 不在配置「${config.name}」的模型列表中`,
    );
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
  } else if (base_url.includes("amr-link.open-design.ai")) {
    // 与 AMR Link 的 /v1/models 实际返回保持同源，避免预览与桌面端数量不一致。
    demo = [
      "claude-haiku-5.5",
      "deepseek-v4-flash",
      "deepseek-v4-flash-vision-exp",
      "deepseek-v4-pro",
      "deepseek-v4.1-flash",
      "deepseek-v4.1-flash-1214",
      "deepseek-v4.1-flash-eco",
      "deepseek-v4.1-flash-eco-1214",
      "glm-5.3-flash",
      "glm-5.3-flashx",
      "glm-5.4",
      "gpt-6-luna",
      "kimi-k2.7-code",
      "kimi-k3.2-flash",
      "kimi-k3.2-flash-eco",
      "magi-2",
      "mimo-v2.6-flash",
      "mimo-v2.6-pro",
      "minimax-m3.1-flash",
      "minimax-m4",
      "muse-ember-1.1",
    ];
  } else {
    demo = ["gpt-4o-mini", "gpt-4o", "gpt-4.1-mini"];
  }
  const existing = loadMockDatabase()
    .model_configs.flatMap((config) => (config.models ?? [config.model]))
    .filter(Boolean);
  return Array.from(new Set([...demo, ...existing])).sort();
}

/**
 * 预览版的 `/models` 元信息。
 *
 * 浏览器预览没有真实网关可问，这里按已知模型名给一份静态元信息；
 * 未收录的模型只返回 id，`contextWindow` 为 null —— 与桌面端「拿不到就不猜」一致。
 */
/** 预览专用：明文 Key 的存储键；与配置 DTO 分离，避免进 model_configs。 */
const MOCK_API_KEY_STORAGE = "ai-bulter:mock:api-keys";

function readMockApiKeys(): Record<string, string> {
  try {
    const raw = window.localStorage.getItem(MOCK_API_KEY_STORAGE);
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function saveMockApiKey(config_id: string, api_key: string): void {
  try {
    const keys = readMockApiKeys();
    keys[config_id] = api_key;
    window.localStorage.setItem(MOCK_API_KEY_STORAGE, JSON.stringify(keys));
  } catch {
    // 隐私模式下写入失败时忽略：预览里「显示 Key」会退化为空值。
  }
}

const DEMO_MODEL_INFOS: Record<string, { contextWindow: number; maxOutputTokens: number | null }> = {
  "gpt-6-luna": { contextWindow: 1_050_000, maxOutputTokens: 128_000 },
  "gpt-5.6-luna": { contextWindow: 1_050_000, maxOutputTokens: 128_000 },
  "gpt-4.1-mini": { contextWindow: 1_047_576, maxOutputTokens: 32_768 },
  "gpt-4o": { contextWindow: 128_000, maxOutputTokens: 16_384 },
  "gpt-4o-mini": { contextWindow: 128_000, maxOutputTokens: 16_384 },
  "grok-4.7": { contextWindow: 500_000, maxOutputTokens: null },
  "deepseek-v4.1-flash": { contextWindow: 1_000_000, maxOutputTokens: null },
  "claude-haiku-5-5": { contextWindow: 200_000, maxOutputTokens: null },
  "glm-5.3": { contextWindow: 200_000, maxOutputTokens: null },
  "kimi-k3": { contextWindow: 256_000, maxOutputTokens: null },
  "kimi-k3.2-flash-eco": { contextWindow: 1_048_000, maxOutputTokens: 32_000 },
  "deepseek-chat": { contextWindow: 65_536, maxOutputTokens: 8_192 },
  "deepseek-reasoner": { contextWindow: 65_536, maxOutputTokens: 8_192 },
  "qwen-plus": { contextWindow: 131_072, maxOutputTokens: null },
  "qwen-max": { contextWindow: 32_768, maxOutputTokens: null },
  "qwen-turbo": { contextWindow: 1_000_000, maxOutputTokens: null },
  "moonshot-v1-8k": { contextWindow: 8_192, maxOutputTokens: null },
  "moonshot-v1-32k": { contextWindow: 32_768, maxOutputTokens: null },
  "moonshot-v1-128k": { contextWindow: 131_072, maxOutputTokens: null },
  "glm-4-plus": { contextWindow: 131_072, maxOutputTokens: null },
  "glm-4-air": { contextWindow: 131_072, maxOutputTokens: null },
  "glm-4-flash": { contextWindow: 131_072, maxOutputTokens: null },
};

/** 视觉能力按模型名判断，与 `inferModelDefaults` 的口径一致。 */
const DEMO_VISION_MODELS = new Set([
  "gpt-4o",
  "gpt-4o-mini",
  "gpt-4.1-mini",
  "gpt-5.6-luna",
  "gpt-6-luna",
  "claude-haiku-5-5",
  "gemini-4-argon",
  "deepseek-v4.1-flash",
]);

async function listModelInfos(args: MockArgs): Promise<
  { id: string; contextWindow: number | null; maxOutputTokens: number | null; inputModalities: string[] }[]
> {
  const models = await listAvailableModels(args);
  return models.map((id) => {
    const known = DEMO_MODEL_INFOS[id];
    const supports_image = DEMO_VISION_MODELS.has(id);
    return {
      id,
      contextWindow: known?.contextWindow ?? null,
      maxOutputTokens: known?.maxOutputTokens ?? null,
      inputModalities: supports_image ? ["text", "image"] : ["text"],
    };
  });
}

/** 与后端同名命令对齐：返回明文 Key 供「显示」按钮使用。 */
function revealModelApiKey(args: MockArgs): string | null {
  const config_id = readString(args, "configId");
  const config = loadMockDatabase().model_configs.find((item) => item.id === config_id);
  if (!config) {
    throw createMockError("notFound", `模型配置 ${config_id} 不存在`);
  }
  // 只有通过本 mock 保存过 Key 的配置才有明文；手工注入的历史数据没有。
  return readMockApiKeys()[config_id] ?? null;
}

/** 输入类型白名单与顺序，与后端 `ALL_INPUT_TYPES` 一致。 */
const INPUT_TYPE_ORDER = ["text", "image", "video", "audio", "pdf"];

/** 网关声明的兜底形态：字段缺失一律按「这一层没意见」处理。 */
function readGatewayMetadata(value: unknown): {
  contextWindow: number | null;
  maxOutputTokens: number | null;
  inputModalities: string[];
} {
  const source = (value ?? {}) as Record<string, unknown>;
  const context = source.contextWindow;
  const output = source.maxOutputTokens;
  const modalities = source.inputModalities;
  return {
    contextWindow:
      typeof context === "number" && Number.isFinite(context) && context > 0 ? context : null,
    maxOutputTokens:
      typeof output === "number" && Number.isFinite(output) && output > 0 ? output : null,
    inputModalities: Array.isArray(modalities)
      ? modalities.filter((item): item is string => typeof item === "string")
      : [],
  };
}

/** 内置思考规则，与后端 `BUILTIN_REASONING` 保持一致。 */
const MOCK_REASONING_RULES: { needle: string; dialect: string | null }[] = [
  { needle: "gpt-oss", dialect: "openai" },
  { needle: "deepseek-r1", dialect: "deepseek" },
  { needle: "deepseek-reasoner", dialect: "deepseek" },
  { needle: "deepseek-v4", dialect: "deepseek" },
  { needle: "qwq", dialect: null },
  { needle: "qvq", dialect: null },
];

function detectMockReasoning(model_id: string): { needle: string; dialect: string | null } | null {
  const name = model_id.trim().toLowerCase();
  return MOCK_REASONING_RULES.find((rule) => name.includes(rule.needle)) ?? null;
}

function normalizeMockInputTypes(modalities: string[]): string[] {
  return INPUT_TYPE_ORDER.filter((wanted) =>
    modalities.some((value) => value.trim().toLowerCase() === wanted),
  );
}

/**
 * 5 层决策的浏览器预览版。
 *
 * 预览里没有真实网络：第 3 层（HuggingFace）恒为空，`DEMO_MODEL_INFOS` /
 * `DEMO_VISION_MODELS` 充当第 4 层的缓存与内置数据。合并顺序与后端
 * `llm::model_metadata` 保持一致，方便两边对照排查。
 */
async function resolveModelMetadata(args: MockArgs) {
  const model_id = readString(args, "modelId").trim();
  if (!model_id) {
    throw createMockError("invalidInput", "模型名不能为空");
  }
  await new Promise((resolve) => {
    window.setTimeout(resolve, 120);
  });

  const gateway = readGatewayMetadata(args.gateway);
  const demo = DEMO_MODEL_INFOS[model_id];
  const demo_image = DEMO_VISION_MODELS.has(model_id);
  const gateway_modalities = normalizeMockInputTypes(gateway.inputModalities);

  const reasoning_rule = detectMockReasoning(model_id);
  const supports_reasoning = reasoning_rule !== null;

  const context_source =
    gateway.contextWindow !== null
      ? "gateway"
      : (demo?.contextWindow ?? null) !== null
        ? "builtin"
        : "safetyDefault";
  const output_source =
    gateway.maxOutputTokens !== null
      ? "gateway"
      : (demo?.maxOutputTokens ?? null) !== null
        ? "builtin"
        : null;
  const input_source =
    gateway_modalities.length > 0 ? "gateway" : demo_image ? "builtin" : "safetyDefault";

  const safety_fallbacks: string[] = [];
  if (context_source === "safetyDefault") safety_fallbacks.push("contextWindow");
  if (output_source === null) safety_fallbacks.push("maxOutputTokens");
  if (input_source === "safetyDefault") safety_fallbacks.push("inputTypes");
  // 预览里没有云端可问：思考能力只能靠内置规则，认不出就落到第 5 层。
  if (!supports_reasoning) safety_fallbacks.push("supportsReasoning");

  const input_types =
    gateway_modalities.length > 0
      ? gateway_modalities
      : demo_image
        ? ["text", "image"]
        : ["text"];

  return {
    modelId: model_id,
    contextWindow:
      gateway.contextWindow ?? demo?.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
    contextWindowSource: context_source,
    maxOutputTokens: gateway.maxOutputTokens ?? demo?.maxOutputTokens ?? null,
    maxOutputTokensSource: output_source,
    inputTypes: input_types,
    inputTypesSource: input_source,
    supportsReasoning: supports_reasoning,
    supportsReasoningSource: supports_reasoning ? "builtin" : "safetyDefault",
    reasoningDialect: reasoning_rule?.dialect ?? null,
    reasoningDialectSource: reasoning_rule ? "builtin" : null,
    huggingfaceRepo: null,
    probedRemote: false,
    safetyFallbacks: safety_fallbacks,
    detectedModalities: input_types,
  };
}
export const model_config_command_handlers: Record<string, MockHandler> = {
  list_model_configs: () => listModelConfigs(),
  list_available_models: (args) => listAvailableModels(args),
  list_model_infos: (args) => listModelInfos(args),
  resolve_model_metadata: (args) => resolveModelMetadata(args),
  reveal_model_api_key: (args) => revealModelApiKey(args),
  save_model_config: (args) => saveModelConfig(parseInput(args)),
  delete_model_config: (args) => {
    deleteModelConfig(readString(args, "configId"));
    return undefined;
  },
  set_default_model_config: (args) => setDefaultModelConfig(readString(args, "configId")),
  // 与桌面端一致：只有默认项生效，没有默认项即视为未配置。
  get_effective_model_config: () =>
    listModelConfigs().find((config) => config.isDefault) ?? null,
  test_model_config: (args) =>
    testModelConfig(
      readString(args, "configId"),
      readOptionalString(args, "modelId") ?? null,
    ),
};
