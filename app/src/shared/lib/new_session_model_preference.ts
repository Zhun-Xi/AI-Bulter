import type { ModelConfigView, ModelReasoningEffort } from "@/types/domain";
import { readModelEffort } from "@/shared/lib/model_effort_preference";

export interface StoredModelSelection {
  config_id: string;
  model: string;
  reasoning_effort: ModelReasoningEffort | null;
}

interface StoredLastUsedModel {
  last: StoredModelSelection | null;
}

const STORAGE_KEY = "ai-bulter:new-session-model-preference";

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

export function readLastUsedModel(): StoredModelSelection | null {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw) as StoredLastUsedModel | null;
    return normalizeSelection(parsed?.last);
  } catch {
    return null;
  }
}

/** 记录上次开启新会话时使用的模型（含思考档位），供下次新会话默认沿用。 */
export function writeLastUsedModel(selection: StoredModelSelection): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ last: selection }));
  } catch {
    // 隐私模式下忽略写入异常，不影响当前会话。
  }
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
 * 优先沿用上次开启新会话时的模型（仍可用时），否则回落到后端默认配置。
 */
export function resolveNewSessionModelSelection(
  configs: ModelConfigView[],
  effective_config_id: string | null,
): StoredModelSelection | null {
  const last = readLastUsedModel();
  if (isSelectionAvailable(configs, last)) {
    return {
      config_id: last.config_id,
      model: last.model,
      reasoning_effort:
        last.reasoning_effort ?? readModelEffort(last.config_id, last.model),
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
