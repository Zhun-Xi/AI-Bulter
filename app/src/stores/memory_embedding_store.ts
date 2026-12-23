import { create } from "zustand";
import {
  getMemoryEmbeddingStatus,
  loadMemoryEmbedding,
  rebuildMemoryEmbeddings,
  saveMemoryEmbeddingConfig,
  testMemoryEmbedding,
  type MemoryModelSourceKind,
  type SaveMemoryEmbeddingConfigParams,
} from "@/api/memory_api";
import type { MemoryEmbeddingStatus, TestMemoryEmbeddingResult } from "@/types/domain";
import { importMemoryModelFromFile } from "@/features/memory/import_memory_model";
import { readErrorMessage, useAppStore } from "@/stores/app_store";

interface MemoryEmbeddingStoreState {
  status: MemoryEmbeddingStatus | null;
  is_loading_status: boolean;
  is_saving_config: boolean;
  is_triggering_local: boolean;
  is_importing_local: boolean;
  is_rebuilding: boolean;
  is_testing: boolean;
  refresh: () => Promise<MemoryEmbeddingStatus | null>;
  saveConfig: (params: SaveMemoryEmbeddingConfigParams) => Promise<MemoryEmbeddingStatus | null>;
  loadLocal: () => Promise<MemoryEmbeddingStatus | null>;
  importLocal: (kind: MemoryModelSourceKind) => Promise<MemoryEmbeddingStatus | null>;
  testEmbedding: (
    params: SaveMemoryEmbeddingConfigParams,
  ) => Promise<TestMemoryEmbeddingResult | null>;
  rebuildEmbeddings: (force?: boolean) => Promise<MemoryEmbeddingStatus | null>;
}

const REBUILD_POLL_INTERVAL_MS = 600;

export const useMemoryEmbeddingStore = create<MemoryEmbeddingStoreState>()((set) => ({
  status: null,
  is_loading_status: false,
  is_saving_config: false,
  is_triggering_local: false,
  is_importing_local: false,
  is_rebuilding: false,
  is_testing: false,

  refresh: async () => {
    set({ is_loading_status: true });
    try {
      const status = await getMemoryEmbeddingStatus();
      set({ status, is_loading_status: false });
      return status;
    } catch {
      set({ is_loading_status: false });
      return null;
    }
  },

  saveConfig: async (params) => {
    set({ is_saving_config: true });
    try {
      const status = await saveMemoryEmbeddingConfig(params);
      set({ status });
      return status;
    } catch (error) {
      useAppStore
        .getState()
        .pushToast(readErrorMessage(error, "保存记忆模型配置失败"), "error");
      return null;
    } finally {
      set({ is_saving_config: false });
    }
  },

  loadLocal: async () => {
    set({ is_triggering_local: true });
    try {
      const status = await loadMemoryEmbedding();
      set({ status });
      return status;
    } catch (error) {
      useAppStore
        .getState()
        .pushToast(readErrorMessage(error, "加载本地记忆模型失败"), "error");
      return null;
    } finally {
      set({ is_triggering_local: false });
    }
  },

  importLocal: async (kind) => {
    set({ is_importing_local: true });
    try {
      await importMemoryModelFromFile(kind);
      const status = await getMemoryEmbeddingStatus();
      set({ status });
      return status;
    } catch (error) {
      useAppStore
        .getState()
        .pushToast(readErrorMessage(error, "导入记忆模型失败"), "error");
      return null;
    } finally {
      set({ is_importing_local: false });
    }
  },

  testEmbedding: async (params) => {
    set({ is_testing: true });
    try {
      const result = await testMemoryEmbedding(params);
      const status = await getMemoryEmbeddingStatus().catch(() => null);
      if (status) {
        set({ status });
      }
      return result;
    } catch (error) {
      useAppStore
        .getState()
        .pushToast(readErrorMessage(error, "测试记忆模型失败"), "error");
      return null;
    } finally {
      set({ is_testing: false });
    }
  },

  rebuildEmbeddings: async (force = false) => {
    set({ is_rebuilding: true });
    // 重建期间轮询状态，让界面能看到 processed / total 实时推进。
    const timer = window.setInterval(() => {
      void getMemoryEmbeddingStatus()
        .then((status) => set({ status }))
        .catch(() => {});
    }, REBUILD_POLL_INTERVAL_MS);
    try {
      const status = await rebuildMemoryEmbeddings(force);
      set({ status });
      useAppStore.getState().pushToast(
        status.rebuild.total > 0
          ? `已重建 ${status.rebuild.processed} 条记忆向量`
          : "所有记忆向量均已是最新",
      );
      return status;
    } catch (error) {
      const status = await getMemoryEmbeddingStatus().catch(() => null);
      if (status) {
        set({ status });
      }
      useAppStore
        .getState()
        .pushToast(readErrorMessage(error, "重建记忆向量失败"), "error");
      return null;
    } finally {
      window.clearInterval(timer);
      set({ is_rebuilding: false });
    }
  },
}));
