import { create } from "zustand";
import {
  convertTempSession,
  createConversationFolder,
  deleteConversation,
  deleteConversationFolder,
  discardTempSession,
  getConversation,
  listConversationFolders,
  listConversations,
  moveConversationToFolder,
  renameConversation,
  renameConversationFolder,
  toggleConversationPinned,
} from "@/api/conversation_api";
import { isTauriEnv } from "@/api/transport";
import type { ConversationFolder, ConversationSummary } from "@/types/domain";
import { useAppStore, readErrorMessage } from "@/stores/app_store";

export interface BatchResult {
  succeeded: number;
  failed: number;
}

interface SessionState {
  conversations: ConversationSummary[];
  folders: ConversationFolder[];
  query: string;
  is_loading: boolean;
  current_conversation_id: string | null;
  last_error: string | null;
  setQuery: (query: string) => void;
  refresh: (query?: string) => Promise<void>;
  /** 以下操作返回是否成功，调用方据此决定是否提示成功或跳转。 */
  rename: (conversation_id: string, title: string) => Promise<boolean>;
  remove: (conversation_id: string) => Promise<boolean>;
  removeMany: (conversation_ids: string[]) => Promise<BatchResult>;
  moveManyToFolder: (conversation_ids: string[], folder_id: string | null) => Promise<BatchResult>;
  togglePin: (conversation_id: string) => Promise<boolean>;
  createFolder: (name: string) => Promise<boolean>;
  renameFolder: (folder_id: string, name: string) => Promise<boolean>;
  deleteFolder: (folder_id: string) => Promise<boolean>;
  moveToFolder: (conversation_id: string, folder_id: string | null) => Promise<boolean>;
  convertTemp: (temp_id: string, title?: string) => Promise<string | null>;
  discardTemp: (temp_id: string) => Promise<boolean>;
  select: (conversation_id: string | null) => void;
}

export const useSessionStore = create<SessionState>()((set, get) => {
  let refresh_token = 0;

  function reportError(error: unknown, fallback: string): void {
    const message = readErrorMessage(error, fallback);
    set({ last_error: message });
    useAppStore.getState().pushToast(message, "error");
  }

  /**
   * 删除会话是显式停止入口：先停止其后台生成，再等流式节点落成终态，
   * 避免删除与生成收尾竞争。最多等约 3 秒，超时仍继续删除，
   * 由后端互斥校验返回与现状一致的错误。
   */
  async function stopGenerationAndWait(conversation_id: string): Promise<void> {
    const { stopGenerationForConversation } = await import("@/stores/chat_store");
    const stopped = await stopGenerationForConversation(conversation_id);
    if (!stopped) {
      return;
    }
    for (let attempt = 0; attempt < 12; attempt += 1) {
      await new Promise<void>((resolve) => setTimeout(resolve, 250));
      try {
        const snapshot = await getConversation(conversation_id);
        if (!snapshot.nodes.some((node) => node.status === "streaming")) {
          return;
        }
      } catch {
        // 会话已不存在（如临时会话被并发丢弃），直接交给后续删除流程。
        return;
      }
    }
  }

  return {
    conversations: [],
    folders: [],
    query: "",
    is_loading: false,
    current_conversation_id: null,
    last_error: null,
    setQuery: (query) => {
      set({ query });
    },
    refresh: async (query) => {
      const token = (refresh_token += 1);
      const next_query = query ?? get().query;
      set({ is_loading: true, last_error: null, query: next_query });
      try {
        const keyword = next_query.trim();
        const [conversations, folders] = await Promise.all([
          listConversations(keyword || undefined),
          listConversationFolders(),
        ]);
        if (token !== refresh_token) {
          return;
        }
        set({ conversations, folders, is_loading: false });
      } catch (error) {
        if (token !== refresh_token) {
          return;
        }
        set({ is_loading: false });
        reportError(error, "加载会话列表失败");
      }
    },
    rename: async (conversation_id, title) => {
      try {
        await renameConversation(conversation_id, title);
        await get().refresh();
        return true;
      } catch (error) {
        reportError(error, "重命名会话失败");
        return false;
      }
    },
    remove: async (conversation_id) => {
      try {
        // 删除即显式停止：后台生成中的会话先停止并等待收尾，再删除。
        await stopGenerationAndWait(conversation_id);
        await deleteConversation(conversation_id);
        if (get().current_conversation_id === conversation_id) {
          set({ current_conversation_id: null });
        }
        await get().refresh();
        return true;
      } catch (error) {
        reportError(error, "删除会话失败");
        return false;
      }
    },
    removeMany: async (conversation_ids) => {
      if (conversation_ids.length === 0) {
        return { succeeded: 0, failed: 0 };
      }
      // 先并发停止所有生成并等收尾（避免多条流式会话串行各等 3 秒），再逐个删除。
      await Promise.all(conversation_ids.map((id) => stopGenerationAndWait(id)));
      let succeeded = 0;
      let failed = 0;
      const deleted_ids = new Set<string>();
      for (const id of conversation_ids) {
        try {
          await deleteConversation(id);
          deleted_ids.add(id);
          succeeded += 1;
        } catch {
          failed += 1;
        }
      }
      if (get().current_conversation_id && deleted_ids.has(get().current_conversation_id!)) {
        set({ current_conversation_id: null });
      }
      await get().refresh();
      return { succeeded, failed };
    },
    moveManyToFolder: async (conversation_ids, folder_id) => {
      let succeeded = 0;
      let failed = 0;
      for (const id of conversation_ids) {
        try {
          await moveConversationToFolder(id, folder_id);
          succeeded += 1;
        } catch {
          failed += 1;
        }
      }
      await get().refresh();
      return { succeeded, failed };
    },
    togglePin: async (conversation_id) => {
      try {
        await toggleConversationPinned(conversation_id);
        await get().refresh();
        return true;
      } catch (error) {
        reportError(error, "更新置顶状态失败");
        return false;
      }
    },
    createFolder: async (name) => {
      try {
        await createConversationFolder(name);
        await get().refresh();
        return true;
      } catch (error) {
        reportError(error, "新建文件夹失败");
        return false;
      }
    },
    renameFolder: async (folder_id, name) => {
      try {
        await renameConversationFolder(folder_id, name);
        await get().refresh();
        return true;
      } catch (error) {
        reportError(error, "重命名文件夹失败");
        return false;
      }
    },
    deleteFolder: async (folder_id) => {
      try {
        await deleteConversationFolder(folder_id);
        await get().refresh();
        return true;
      } catch (error) {
        reportError(error, "删除文件夹失败");
        return false;
      }
    },
    moveToFolder: async (conversation_id, folder_id) => {
      try {
        await moveConversationToFolder(conversation_id, folder_id);
        await get().refresh();
        return true;
      } catch (error) {
        reportError(error, "移动会话失败");
        return false;
      }
    },
    convertTemp: async (temp_id, title) => {
      try {
        const snapshot = await convertTempSession(temp_id, title);
        set({ current_conversation_id: snapshot.conversation.id });
        await get().refresh();
        return snapshot.conversation.id;
      } catch (error) {
        reportError(error, "转为正式会话失败");
        return null;
      }
    },
    discardTemp: async (temp_id) => {
      try {
        // 临时会话没有后端删除保护，丢弃前必须显式停止并等待收尾。
        await stopGenerationAndWait(temp_id);
        await discardTempSession(temp_id);
        if (get().current_conversation_id === temp_id) {
          set({ current_conversation_id: null });
        }
        await get().refresh();
        return true;
      } catch (error) {
        reportError(error, "丢弃临时会话失败");
        return false;
      }
    },
    select: (conversation_id) => {
      set({ current_conversation_id: conversation_id });
    },
  };
});

const CONVERSATION_TITLE_UPDATED_EVENT = "conversation-title-updated";

if (isTauriEnv()) {
  // 后台自动话题命名完成：静默刷新会话列表，侧栏与聊天页/历史页标题随之更新。
  void import("@tauri-apps/api/event")
    .then(({ listen }) =>
      listen(CONVERSATION_TITLE_UPDATED_EVENT, () => {
        void useSessionStore.getState().refresh();
      }),
    )
    .catch(() => {
      // 事件监听不可用时忽略；切换会话/窗口重新聚焦仍会刷新列表。
    });
}
