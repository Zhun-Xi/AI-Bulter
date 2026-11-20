import { create } from "zustand";
import {
  deleteModelConfig,
  listModelConfigs,
  saveModelConfig,
  setDefaultModelConfig,
  testModelConfig,
} from "@/api/model_config_api";
import type { ModelConfigInput, ModelConfigView, TestModelResult } from "@/types/domain";
import { readErrorMessage, useAppStore } from "@/stores/app_store";

interface ModelConfigState {
  configs: ModelConfigView[];
  is_loading: boolean;
  is_saving: boolean;
  last_error: string | null;
  test_results: Record<string, TestModelResult>;
  refresh: () => Promise<void>;
  save: (input: ModelConfigInput) => Promise<ModelConfigView | null>;
  remove: (config_id: string) => Promise<void>;
  setDefault: (config_id: string) => Promise<boolean>;
  test: (config_id: string) => Promise<TestModelResult | null>;
}

export const useModelConfigStore = create<ModelConfigState>()((set, get) => {
  function reportError(error: unknown, fallback: string): void {
    const message = readErrorMessage(error, fallback);
    set({ last_error: message });
    useAppStore.getState().pushToast(message, "error");
  }

  return {
    configs: [],
    is_loading: false,
    is_saving: false,
    last_error: null,
    test_results: {},
    refresh: async () => {
      set({ is_loading: true, last_error: null });
      try {
        const configs = await listModelConfigs();
        set({ configs, is_loading: false });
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
        set({ configs });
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
  };
});
