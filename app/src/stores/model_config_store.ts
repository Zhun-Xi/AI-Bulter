import { create } from "zustand";
import {
  deleteModelConfig,
  getEffectiveModelConfig,
  listModelConfigs,
  saveModelConfig,
  setDefaultModelConfig,
  testModelConfig,
} from "@/api/model_config_api";
import type { ModelConfigInput, ModelConfigView, TestModelResult } from "@/types/domain";
import { readErrorMessage, useAppStore } from "@/stores/app_store";

interface ModelConfigState {
  configs: ModelConfigView[];
  /** 后端解析后的有效配置 id，默认项缺失时也已回退。 */
  effective_config_id: string | null;
  is_loading: boolean;
  is_saving: boolean;
  last_error: string | null;
  test_results: Record<string, TestModelResult>;
  refresh: () => Promise<void>;
  save: (input: ModelConfigInput) => Promise<ModelConfigView | null>;
  remove: (config_id: string) => Promise<void>;
  setDefault: (config_id: string) => Promise<boolean>;
  /** 测试整配置（主模型）连通性，结果以 config_id 为 key。 */
  test: (config_id: string) => Promise<TestModelResult | null>;
  /** 测试配置内单个模型，结果以 `config_id:model_id` 为 key。 */
  testModel: (config_id: string, model_id: string) => Promise<TestModelResult | null>;
}

export const useModelConfigStore = create<ModelConfigState>()((set, get) => {
  function reportError(error: unknown, fallback: string): void {
    const message = readErrorMessage(error, fallback);
    set({ last_error: message });
    useAppStore.getState().pushToast(message, "error");
  }

  return {
    configs: [],
    effective_config_id: null,
    is_loading: false,
    is_saving: false,
    last_error: null,
    test_results: {},
    refresh: async () => {
      set({ is_loading: true, last_error: null });
      try {
        const [configs, effective] = await Promise.all([
          listModelConfigs(),
          getEffectiveModelConfig(),
        ]);
        set({
          configs,
          effective_config_id: effective?.id ?? null,
          is_loading: false,
        });
      } catch (error) {
        set({ is_loading: false });
        reportError(error, "加载模型配置失败");
      }
    },
    save: async (input) => {
      set({ is_saving: true, last_error: null });
      try {
        const config = await saveModelConfig(input);
        await get().refresh();
        return config;
      } catch (error) {
        reportError(error, "保存模型配置失败");
        return null;
      } finally {
        set({ is_saving: false });
      }
    },
    remove: async (config_id) => {
      try {
        await deleteModelConfig(config_id);
        set((state) => {
          const next_results = { ...state.test_results };
          delete next_results[config_id];
          // 逐模型测试结果同样属于该配置，一并清掉避免残留。
          const model_key_prefix = `${config_id}:`;
          for (const key of Object.keys(next_results)) {
            if (key.startsWith(model_key_prefix)) {
              delete next_results[key];
            }
          }
          return { test_results: next_results };
        });
        await get().refresh();
      } catch (error) {
        reportError(error, "删除模型配置失败");
      }
    },
    setDefault: async (config_id) => {
      try {
        const configs = await setDefaultModelConfig(config_id);
        set({ configs, effective_config_id: config_id });
        return true;
      } catch (error) {
        reportError(error, "设置默认模型失败");
        return false;
      }
    },
    test: async (config_id) => {
      try {
        const result = await testModelConfig(config_id);
        set((state) => ({
          test_results: { ...state.test_results, [config_id]: result },
        }));
        return result;
      } catch (error) {
        reportError(error, "测试连接失败");
        return null;
      }
    },
    testModel: async (config_id, model_id) => {
      try {
        const result = await testModelConfig(config_id, model_id);
        set((state) => ({
          test_results: {
            ...state.test_results,
            [`${config_id}:${model_id}`]: result,
          },
        }));
        return result;
      } catch (error) {
        reportError(error, "测试模型连接失败");
        return null;
      }
    },
  };
});
