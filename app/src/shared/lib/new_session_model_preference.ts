import type { ModelConfigView, ModelReasoningEffort } from "@/types/domain";
import { readModelEffort } from "@/shared/lib/model_effort_preference";

/** 新会话默认模型策略：沿用上次 / 固定默认。 */
export type NewSessionModelMode = "last" | "fixed";

export interface StoredModelSelection {
  config_id: string;
  model: string;
  reasoning_effort: ModelReasoningEffort | null;
}

export interface NewSessionModelPreference {
  mode: NewSessionModelMode;
  fixed: StoredModelSelection | null;
  last: StoredModelSelection | null;
}

const STORAGE_KEY = "ai-bulter:new-session-model-preference";

const DEFAULT_PREFERENCE: NewSessionModelPreference = {
  mode: "fixed",
  fixed: null,
  last: null,
};

function normalizeSelection(raw: unknown): StoredModelSelection | null {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const candidate = raw as Record<string, unknown>;
  const config_id = typeof candidate.config_id === "string" ? candidate.config_id.trim() : "";
  const model = typeof candidate.model === "string" ? candidate.model.trim() : "";
  if (!config_id || !model) {
    return null;
  }
  const reasoning_effort =
    typeof candidate.reasoning_effort === "string" && candidate.reasoning_effort.trim()
      ? candidate.reasoning_effort.trim()
      : null;
  return { config_id, model, reasoning_effort };
}

export function readNewSessionModelPreference(): NewSessionModelPreference {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return { ...DEFAULT_PREFERENCE };
    }
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const mode: NewSessionModelMode = parsed?.mode === "last" ? "last" : "fixed";
    return {
      mode,
      fixed: normalizeSelection(parsed?.fixed),
      last: normalizeSelection(parsed?.last),
    };
  } catch {
    return { ...DEFAULT_PREFERENCE };
  }
}

function writePreference(next: NewSessionModelPreference): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // 隐私模式下忽略写入异常，不影响当前会话。
  }
}

export function writeNewSessionModelMode(mode: NewSessionModelMode): NewSessionModelPreference {
  const current = readNewSessionModelPreference();
  const next: NewSessionModelPreference = { ...current, mode };
  writePreference(next);
  return next;
}

export function writeFixedDefaultModel(
  selection: StoredModelSelection | null,
): NewSessionModelPreference {
  const current = readNewSessionModelPreference();
  const next: NewSessionModelPreference = { ...current, fixed: selection };
  writePreference(next);
  return next;
}

export function writeLastUsedModel(selection: StoredModelSelection): NewSessionModelPreference {
  const current = readNewSessionModelPreference();
  const next: NewSessionModelPreference = { ...current, last: selection };
  writePreference(next);
  return next;
}

function isSelectionAvailable(
  configs: ModelConfigView[],
  selection: StoredModelSelection | null,
): selection is StoredModelSelection {
  if (!selection) {
    return false;
  }
  const config = configs.find((item) => item.id === selection.config_id);
  return Boolean(config && config.models.includes(selection.model));
}

/**
 * 解析新会话应使用的初始模型选择：
 * 优先按当前模式取 `last` 或 `fixed`，若不可用或未指定则回落到后端默认配置。
 */
export function resolveNewSessionModelSelection(
  configs: ModelConfigView[],
  effective_config_id: string | null,
  preference: NewSessionModelPreference = readNewSessionModelPreference(),
): StoredModelSelection | null {
  const preferred = preference.mode === "last" ? preference.last : preference.fixed;
  if (isSelectionAvailable(configs, preferred)) {
    return {
      config_id: preferred.config_id,
      model: preferred.model,
      reasoning_effort:
        preferred.reasoning_effort ?? readModelEffort(preferred.config_id, preferred.model),
    };
  }
  const fallback =
    configs.find((config) => config.id === effective_config_id) ?? configs[0] ?? null;
  if (!fallback) {
    return null;
  }
  const model = fallback.model || fallback.models[0] || "";
  if (!model) {
    return null;
  }
  return {
    config_id: fallback.id,
    model,
    reasoning_effort: readModelEffort(fallback.id, model),
  };
}
