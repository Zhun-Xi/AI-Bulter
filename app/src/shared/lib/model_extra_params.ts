import type { ModelConfigExtraParam, ModelExtraParamType } from "@/types/domain";

export const MAX_MODEL_EXTRA_PARAMS = 32;
export const MAX_MODEL_EXTRA_PARAM_KEY_CHARS = 64;
export const MAX_MODEL_EXTRA_PARAM_STRING_CHARS = 4000;
export const MAX_MODEL_EXTRA_PARAM_JSON_CHARS = 8000;
export const MAX_MODEL_EXTRA_PARAM_JSON_DEPTH = 5;
export const MAX_MODEL_EXTRA_PARAMS_TOTAL_CHARS = 16000;

/** 请求骨架与内置推理字段，额外参数不可覆盖（与后端保持一致）。 */
export const RESERVED_MODEL_EXTRA_PARAM_KEYS = [
  "model",
  "messages",
  "stream",
  "tools",
  "tool_choice",
  "temperature",
  "max_tokens",
  "reasoning_effort",
  "thinking",
  "thinkingConfig",
];

export const MODEL_EXTRA_PARAM_TYPES: { value: ModelExtraParamType; label: string }[] = [
  { value: "string", label: "字符串" },
  { value: "number", label: "数字" },
  { value: "boolean", label: "布尔" },
  { value: "json", label: "JSON" },
];

export function isReservedModelExtraParamKey(key: string): boolean {
  const normalized = key.trim().toLowerCase();
  return RESERVED_MODEL_EXTRA_PARAM_KEYS.some((reserved) => reserved.toLowerCase() === normalized);
}

function jsonDepth(value: unknown): number {
  if (Array.isArray(value)) {
    return 1 + (value.length ? Math.max(...value.map(jsonDepth)) : 0);
  }
  if (value && typeof value === "object") {
    const children = Object.values(value as Record<string, unknown>);
    return 1 + (children.length ? Math.max(...children.map(jsonDepth)) : 0);
  }
  return 1;
}

export interface ModelExtraParamsValidation {
  errors: string[];
  normalized: ModelConfigExtraParam[];
}

/**
 * 校验并规范化额外参数；规则与 Rust 侧 `validate_extra_params` 一一对应，
 * 保证浏览器 mock 与桌面端保存行为一致。
 */
export function validateModelExtraParams(
  entries: ModelConfigExtraParam[],
): ModelExtraParamsValidation {
  const errors: string[] = [];
  const normalized: ModelConfigExtraParam[] = [];
  if (entries.length > MAX_MODEL_EXTRA_PARAMS) {
    return {
      errors: [`额外参数最多 ${MAX_MODEL_EXTRA_PARAMS} 项`],
      normalized: [],
    };
  }
  const seen = new Set<string>();
  entries.forEach((entry, index) => {
    const prefix = `第 ${index + 1} 项：`;
    const key = entry.key.trim();
    if (!key) {
      errors.push(`${prefix}键不能为空`);
      return;
    }
    if (key.length > MAX_MODEL_EXTRA_PARAM_KEY_CHARS) {
      errors.push(`${prefix}键长度不能超过 ${MAX_MODEL_EXTRA_PARAM_KEY_CHARS} 字符`);
      return;
    }
    if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(key)) {
      errors.push(`${prefix}键只能由字母、数字、下划线、点和短横线组成，且需以字母或下划线开头`);
      return;
    }
    if (isReservedModelExtraParamKey(key)) {
      errors.push(`${prefix}「${key}」是内置请求字段，不允许覆盖`);
      return;
    }
    if (seen.has(key)) {
      errors.push(`${prefix}「${key}」键重复`);
      return;
    }
    seen.add(key);

    let value = entry.value;
    switch (entry.valueType) {
      case "string":
        if (value.length > MAX_MODEL_EXTRA_PARAM_STRING_CHARS) {
          errors.push(`${prefix}字符串长度不能超过 ${MAX_MODEL_EXTRA_PARAM_STRING_CHARS} 字符`);
          return;
        }
        break;
      case "number": {
        const parsed = Number(value.trim());
        if (!value.trim() || !Number.isFinite(parsed)) {
          errors.push(`${prefix}不是合法数字`);
          return;
        }
        value = String(parsed);
        break;
      }
      case "boolean": {
        const lowered = value.trim().toLowerCase();
        if (lowered !== "true" && lowered !== "false") {
          errors.push(`${prefix}布尔值只能是 true 或 false`);
          return;
        }
        value = lowered;
        break;
      }
      case "json": {
        try {
          const parsed: unknown = JSON.parse(value);
          if (jsonDepth(parsed) > MAX_MODEL_EXTRA_PARAM_JSON_DEPTH) {
            errors.push(`${prefix}JSON 嵌套层级不能超过 ${MAX_MODEL_EXTRA_PARAM_JSON_DEPTH} 层`);
            return;
          }
          const serialized = JSON.stringify(parsed);
          if (serialized.length > MAX_MODEL_EXTRA_PARAM_JSON_CHARS) {
            errors.push(`${prefix}JSON 序列化后不能超过 ${MAX_MODEL_EXTRA_PARAM_JSON_CHARS} 字符`);
            return;
          }
          value = serialized;
        } catch {
          errors.push(`${prefix}不是合法的 JSON`);
          return;
        }
        break;
      }
      default:
        errors.push(`${prefix}类型不受支持`);
        return;
    }
    normalized.push({ key, valueType: entry.valueType, value });
  });

  const totalChars = normalized.reduce((sum, entry) => sum + entry.key.length + entry.value.length, 0);
  if (totalChars > MAX_MODEL_EXTRA_PARAMS_TOTAL_CHARS) {
    errors.push(`额外参数总长度不能超过 ${MAX_MODEL_EXTRA_PARAMS_TOTAL_CHARS} 字符`);
  }
  return { errors, normalized };
}
