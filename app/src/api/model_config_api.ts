import { invokeCommand } from "@/api/transport";
import type { ModelConfigInput, ModelConfigView, TestModelResult } from "@/types/domain";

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

export function testModelConfig(config_id: string): Promise<TestModelResult> {
  return invokeCommand<TestModelResult>("test_model_config", { configId: config_id });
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

/** 按 OpenAI 兼容的 `/models` 拉取候选模型名。 */
export function listAvailableModels(params: ListAvailableModelsParams): Promise<string[]> {
  return invokeCommand<string[]>("list_available_models", {
    baseUrl: params.baseUrl,
    apiKey: params.apiKey ?? null,
    configId: params.configId ?? null,
  });
}
