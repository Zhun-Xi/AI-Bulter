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
